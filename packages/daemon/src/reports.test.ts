import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker, Store } from "@headroom/core";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { AnyProcedure } from "@procedures/client";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import { afterEach, describe, expect, it } from "vitest";
import { connectTo, type Connection } from "./client.ts";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry } from "./serve-parts.ts";
import { poolReportLines, type PoolReport } from "./pool-report.ts";
import { diskProcedures } from "./procedures.ts";
import { REPORT_OUTCOME_ATTRIBUTE } from "./report-run.ts";
import { headReportLines, type HeadReport } from "./head-report.ts";
import { paceReportLines, type PaceReport } from "./pace-report.ts";
import { callHeadReport, callPaceReport, callPoolReport, HEAD_REPORT_DURATION_METRIC, HEAD_REPORT_RUNS_METRIC, HEAD_REPORT_SPAN, PACE_REPORT_DURATION_METRIC, PACE_REPORT_RUNS_METRIC, PACE_REPORT_SPAN, POOL_REPORT_DURATION_METRIC, POOL_REPORT_RUNS_METRIC, POOL_REPORT_SPAN, reportProcedures, type PoolReportWork } from "./reports.ts";
import { startTelemetry } from "./telemetry.ts";

const TOKEN = "reports-test-token";
const NOW = Date.UTC(2026, 11, 1, 12);
const stops: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function starts the traces and the metrics with the exporters of a capture. */
function captured(): TelemetryCapture {
  const capture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
  stops.push(() => context.shutdown());
  return capture;
}

/** This function serves procedures as the daemon does, and gives a connection of the client. */
async function host(procedures: readonly AnyProcedure[]): Promise<Connection> {
  const options = peerHostOptions(
    { id: "headroom-test", transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }], registry: daemonRegistry(procedures), policy: daemonPolicy(TOKEN) },
    "headroom",
  );
  const server = createServer(createProcedureHost({ ...options, listen: undefined }).handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return connectTo({ pid: process.pid, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, token: TOKEN, startedAt: new Date(0).toISOString() });
}

/** This function makes the file of a store with a count of ended leases, one each 20 minutes before `NOW`. */
function storeFile(count: number): string {
  const folder = mkdtempSync(join(tmpdir(), "headroom-reports-"));
  stops.push(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "headroom.db");
  const store = new Store(path);
  let id = 0;
  for (let index = 0; index < count; index += 1) {
    const at = NOW - (index + 1) * 20 * 60_000;
    const broker = new Broker({ now: () => at, newId: () => `l${(id += 1)}` });
    const lease = broker.request({ holder: "shop", job: "vitest run", amounts: { memory: 2000 } });
    store.saveLease({ ...lease, state: "released", grantedAt: at, endedAt: at + 10 * 60_000, peakMb: 900, processes: 20 });
    store.saveSample(at, { totalMb: 28_000, availableMb: 15_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }, []);
  }
  store.close();
  return path;
}

const REPORT = { passed: true, leases: 4, samples: 9 } as PoolReport;

describe("the procedure report.pool", () => {
  it("replays a store in a worker thread and gives the report over HTTP", async () => {
    const path = storeFile(200);
    const connection = await host(reportProcedures({ path: () => path, now: () => NOW }));
    const report = await callPoolReport(connection, { days: 2, level: 0.99 }, { path: "/nowhere/none.db", now: NOW });
    expect(report.folds).toHaveLength(3);
    expect(report.folds.at(-1)).toBe(NOW);
    expect(report.leases).toBeGreaterThan(50);
    expect(report.samples).toBe(report.leases);
    expect(report.gates).toHaveLength(2);
    expect(poolReportLines(report).at(-1)).toMatch(/^Gate: /);
  }, 30_000);

  it("gives a child span, a count and a duration for each replay, with its outcome", async () => {
    const capture = captured();
    const meters = captureTelemetry();
    stops.push(() => meters.shutdown());
    let fail = false;
    const connection = await host(
      reportProcedures({ path: () => "store", now: () => NOW, meter: meters.meterProvider.getMeter("test"), run: async () => (fail ? Promise.reject(new Error("no store")) : REPORT) }),
    );
    await connection.call(["report", "pool"], {});
    fail = true;
    await expect(connection.call(["report", "pool"], {})).rejects.toThrow();
    const spans = await capture.spans();
    const replays = spans.filter((span) => span.name === POOL_REPORT_SPAN);
    expect(replays.map((span) => span.attributes[REPORT_OUTCOME_ATTRIBUTE])).toEqual(["pass", "error"]);
    expect(replays[0]?.attributes).toMatchObject({ "headroom.report.days": 7, "headroom.report.leases": 4, "headroom.report.samples": 9 });
    expect(spans.some((span) => span.spanContext().spanId === replays[0]?.parentSpanContext?.spanId)).toBe(true);
    // A point has the name and the attributes. A duration has one point for each outcome.
    const points = await meters.metricPoints();
    for (const name of [POOL_REPORT_RUNS_METRIC, POOL_REPORT_DURATION_METRIC]) {
      expect(points.filter((point) => point.name === name).map((point) => point.attributes[REPORT_OUTCOME_ATTRIBUTE])).toEqual(["pass", "error"]);
    }
  }, 30_000);

  it("gives the outcome none to a replay with no verdict, and not a failed gate", async () => {
    const capture = captured();
    const meters = captureTelemetry();
    stops.push(() => meters.shutdown());
    const connection = await host(
      reportProcedures({ path: () => "store", now: () => NOW, meter: meters.meterProvider.getMeter("test"), run: async () => ({ ...REPORT, passed: null }) }),
    );
    await connection.call(["report", "pool"], {});
    const replays = (await capture.spans()).filter((span) => span.name === POOL_REPORT_SPAN);
    expect(replays.map((span) => span.attributes[REPORT_OUTCOME_ATTRIBUTE])).toEqual(["none"]);
    const points = await meters.metricPoints();
    for (const name of [POOL_REPORT_RUNS_METRIC, POOL_REPORT_DURATION_METRIC]) {
      expect(points.filter((point) => point.name === name).map((point) => point.attributes[REPORT_OUTCOME_ATTRIBUTE])).toEqual(["none"]);
    }
  }, 30_000);

  it("runs one replay at a time, and joins two calls with the same input", async () => {
    const works: PoolReportWork[] = [];
    let running = 0;
    let most = 0;
    const connection = await host(
      reportProcedures({
        path: () => "store",
        now: () => NOW,
        run: async (work) => {
          works.push(work);
          most = Math.max(most, (running += 1));
          await new Promise((resolve) => setTimeout(resolve, 150));
          running -= 1;
          return REPORT;
        },
      }),
    );
    const call = (days: number): Promise<unknown> => connection.call(["report", "pool"], { days });
    await Promise.all([call(3), call(3), call(4), call(5)]);
    expect(works.map((work) => work.days).toSorted()).toEqual([3, 4, 5]);
    expect(most).toBe(1);
  }, 30_000);

  it("tells that a store has too few leases, through the worker and the host", async () => {
    const path = storeFile(0);
    const connection = await host(reportProcedures({ path: () => path, now: () => NOW }));
    await expect(connection.call(["report", "pool"], { days: 2 })).rejects.toThrow("no lease on a day with a table of peaks: 0 leases in the 2 days");
  }, 30_000);

  it("refuses a window of one day and a level outside the policy", async () => {
    const connection = await host(reportProcedures({ path: () => "store", run: async () => REPORT }));
    await expect(connection.call(["report", "pool"], { days: 1 })).rejects.toThrow();
    await expect(connection.call(["report", "pool"], { level: 7 })).rejects.toThrow();
    await expect(connection.call(["report", "pool"], { zone: "Nowhere/None" })).rejects.toThrow();
  });

  it("reads the store in the process of the command with no daemon, and with a daemon that has no such procedure", async () => {
    const path = storeFile(200);
    const older = await host(diskProcedures(() => null));
    for (const connection of [null, older]) {
      const report = await callPoolReport(connection, { days: 2, level: 0.99 }, { path, now: NOW });
      expect(report.leases).toBeGreaterThan(50);
    }
    // An error of the replay itself is not a reason for a second replay.
    const broken = await host(reportProcedures({ path: () => "store", run: async () => Promise.reject(new Error("the store is broken")) }));
    await expect(callPoolReport(broken, { days: 2, level: 0.99 }, { path, now: NOW })).rejects.toThrow("the store is broken");
  }, 30_000);
});

describe("the procedure report.pace", () => {
  it("replays a store in a worker thread, and gives the same report from the process of the command", async () => {
    const path = storeFile(200);
    const connection = await host(reportProcedures({ path: () => path, now: () => NOW }));
    const report = await callPaceReport(connection, { days: 2 }, { path: "/nowhere/none.db", now: NOW });
    expect(report.current).toMatchObject({ factor: 2, leases: 144, budgeted: 144, falsePauses: 0, storms: 0 });
    // An interval with no false pause of 144 leases goes to 2.6%, so the gate does not pass with few leases.
    expect(report.passed).toBe(false);
    expect(paceReportLines(report).at(-1)).toMatch(/^Gate: FAIL/);
    const older = await host(diskProcedures(() => null));
    expect(await callPaceReport(older, { days: 2 }, { path, now: NOW })).toEqual(report);
  }, 30_000);

  it("gives a child span, a count and a duration for each report, with its outcome", async () => {
    const capture = captured();
    const meters = captureTelemetry();
    stops.push(() => meters.shutdown());
    const report = { passed: null, current: { leases: 3, falsePauses: 0 } } as PaceReport;
    const connection = await host(reportProcedures({ path: () => "store", now: () => NOW, meter: meters.meterProvider.getMeter("test"), runPace: async () => report }));
    await connection.call(["report", "pace"], {});
    const span = (await capture.spans()).find((each) => each.name === PACE_REPORT_SPAN);
    expect(span?.attributes).toMatchObject({ [REPORT_OUTCOME_ATTRIBUTE]: "none", "headroom.report.days": 7, "headroom.report.leases": 3, "headroom.report.false_pauses": 0 });
    const points = await meters.metricPoints();
    for (const name of [PACE_REPORT_RUNS_METRIC, PACE_REPORT_DURATION_METRIC]) {
      expect(points.filter((point) => point.name === name).map((point) => point.attributes[REPORT_OUTCOME_ATTRIBUTE])).toEqual(["none"]);
    }
  }, 30_000);
});

describe("the procedure report.head", () => {
  it("replays each hour of a store in a worker thread, and gives the same report from the process of the command", async () => {
    const path = storeFile(200);
    const connection = await host(reportProcedures({ path: () => path, now: () => NOW }));
    const report = await callHeadReport(connection, { days: 1 }, { path: "/nowhere/none.db", now: NOW });
    // One lease each 20 minutes on a free computer: no lease waits, so the gate has no read.
    expect(report).toMatchObject({ hours: 24, leases: 72, reserveMb: 1024, headWaitMs: 60_000, rows: [], passed: null });
    expect(headReportLines(report).at(-1)).toMatch(/^Gate: no read/);
    const older = await host(diskProcedures(() => null));
    expect(await callHeadReport(older, { days: 1 }, { path, now: NOW })).toEqual(report);
  }, 30_000);

  it("gives a child span, a count and a duration for each replay, and joins two calls with the same days", async () => {
    const capture = captured();
    const meters = captureTelemetry();
    stops.push(() => meters.shutdown());
    let runs = 0;
    const connection = await host(
      reportProcedures({
        path: () => "store",
        now: () => NOW,
        meter: meters.meterProvider.getMeter("test"),
        runHead: async () => {
          runs += 1;
          await new Promise((resolve) => setTimeout(resolve, 150));
          return { passed: false, hours: 5, leases: 40 } as HeadReport;
        },
      }),
    );
    await Promise.all([connection.call(["report", "head"], {}), connection.call(["report", "head"], { days: 7 })]);
    expect(runs).toBe(1);
    const spans = (await capture.spans()).filter((each) => each.name === HEAD_REPORT_SPAN);
    expect(spans.map((span) => span.attributes)).toMatchObject([{ [REPORT_OUTCOME_ATTRIBUTE]: "fail", "headroom.report.days": 7, "headroom.report.leases": 40, "headroom.report.hours": 5 }]);
    const points = await meters.metricPoints();
    for (const name of [HEAD_REPORT_RUNS_METRIC, HEAD_REPORT_DURATION_METRIC]) {
      expect(points.filter((point) => point.name === name).map((point) => point.attributes[REPORT_OUTCOME_ATTRIBUTE])).toEqual(["fail"]);
    }
    await expect(connection.call(["report", "head"], { days: 40 })).rejects.toThrow();
  }, 30_000);
});
