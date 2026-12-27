import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, PEAK_FLOOR_CODE, PeakFloorError, Store, type JobKey, type Lease, type Sampler } from "@headroom/core";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { connectTo, isPeakFloorRefusal } from "./client.ts";
import { DeferredStarts } from "./deferred.ts";
import { EXPECTED_REFUSAL_ATTRIBUTE } from "./expected-refusal.ts";
import { startTestHost } from "./fixtures/test-host.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";
import { FLOOR_REFUSALS_METRIC } from "./floor-count.ts";
import { keyOfRun } from "./job-key.ts";
import { resourceProcedures } from "./procedures.ts";
import { LEASE_DECISION_SPAN, LEASE_REFUSAL_ATTRIBUTE } from "./spans.ts";
import { startTelemetry } from "./telemetry.ts";

const ENV = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
const dirs: string[] = [];
const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
  processes: () => [],
  close: () => undefined,
};

/** This function starts the traces and the metrics with a capture, and stops them after the test. */
function capturedContext(): TelemetryCapture {
  const capture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({
    version: "0.0.0-test",
    spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
    meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
    env: {},
  });
  stops.push(() => context.shutdown());
  return capture;
}

/** This function writes a run of a command that ended with a peak of `peakMb`, with its key, as a lease of the daemon does. */
function seedRun(store: Store, id: string, key: JobKey, peakMb: number, endedAt: number): void {
  store.saveLease({
    id,
    holder: "visuals",
    job: "visuals bundle",
    amounts: { memory: 900 },
    priority: 0,
    pid: null,
    ttlMs: 60_000,
    state: "released",
    requestedAt: endedAt - 2000,
    grantedAt: endedAt - 1900,
    endedAt,
    heartbeatAt: 0,
    reason: null,
    peakMb,
    exitCode: 0,
  } as Lease);
  store.saveLeaseKey(id, key, { mb: null, rung: "none", runs: 0, peakMb: null }, { ms: 1000, from: "all", runs: 0 });
}

describe("isPeakFloorRefusal (H215)", () => {
  it("tells a refusal of the floor from the other errors", () => {
    expect(isPeakFloorRefusal(Object.assign(new Error("below the floor"), { code: PEAK_FLOOR_CODE }))).toBe(true);
    expect(isPeakFloorRefusal(Object.assign(new Error("no answer"), { code: "NETWORK_ERROR" }))).toBe(false);
    expect(isPeakFloorRefusal({ code: PEAK_FLOOR_CODE })).toBe(false);
    expect(isPeakFloorRefusal(null)).toBe(false);
  });
});

describe("The floor through the procedures (H215)", () => {
  it("refuses a lease and a deferred lease below the floor, and takes the reason of --below-peak", async () => {
    const now = 10_000_000;
    const dir = mkdtempSync(join(tmpdir(), "headroom-floor-"));
    dirs.push(dir);
    const store = new Store(join(dir, "floor.db"));
    const key: JobKey = { kind: "build", repo: "visuals", lock: "0123456789abcdef", filter: ".", warm: true, packages: 400, command: "pnpm -s build" };
    seedRun(store, "seed-run-0001", key, 803, now - 1000);
    const engine = new Engine({ sampler, store, now: () => now, sessionsDir: "/nowhere" });
    engine.tick();
    const deferred = new DeferredStarts({ leases: engine, launch: () => undefined, now: () => now, write: () => undefined });
    const procedures = resourceProcedures(engine, () => null, deferred);
    const call = async (name: string, input: unknown): Promise<Lease> => {
      const procedure = procedures.find((each) => each.path.join(".") === name);
      if (procedure === undefined) throw new Error(`no procedure ${name}`);
      const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
      const handler = procedure.handler as unknown as (value: unknown, context: unknown) => Promise<Lease>;
      // Each call has a span of its own, as the host gives it.
      return trace.getTracer("test").startActiveSpan(name, async (span) => {
        try {
          return await handler(parsed, {});
        } finally {
          span.end();
        }
      });
    };
    const base = { holder: "visuals", job: "visuals bundle retry", amounts: { memory: 500 }, key };
    const capture = capturedContext();
    await expect(call("resources.lease", base)).rejects.toBeInstanceOf(PeakFloorError);
    const { resourceMetrics } = await capture.metricReader.collect();
    const refusals = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).find(({ descriptor }) => descriptor.name === FLOOR_REFUSALS_METRIC);
    expect(refusals?.dataPoints.map((point) => point.attributes)).toEqual([{ "headroom.floor.detached": false }]);
    // The span of the call has the mark of a usual refusal, so a reader of the errors leaves it out.
    const marks = async (name: string) => (await capture.spans()).filter((span) => span.name === name).map((span) => span.attributes[EXPECTED_REFUSAL_ATTRIBUTE]);
    expect(await marks("resources.lease")).toEqual([true]);
    await expect(call("resources.lease", base)).rejects.toMatchObject({ code: PEAK_FLOOR_CODE, floor: { floorMb: 884 } });
    const start = { args: ["--job", "visuals bundle retry"], cwd: dir, env: {}, waitMs: 60_000 };
    await expect(call("resources.defer", { ...base, log: join(dir, "job.log"), start })).rejects.toBeInstanceOf(PeakFloorError);
    expect(store.activeLeases()).toHaveLength(0);
    expect(await marks("resources.defer")).toEqual([true]);
    // H218: each refusal has its row, also the one of the deferred lease.
    expect(store.floorRefusals(0).map((row) => [row.statedMb, row.floorMb])).toEqual([[500, 884], [500, 884], [500, 884]]);
    const below = await call("resources.lease", { ...base, belowPeak: "a half input" });
    expect(below.state).toBe("granted");
    expect(store.leaseKeyRow(below.id)).toMatchObject({ floorMb: 884, belowPeak: "a half input" });
    // A lease that the engine gives has no mark.
    expect(await marks("resources.lease")).toEqual([true, true, undefined]);
    // An empty reason is not a reason: the schema refuses it.
    await expect(call("resources.lease", { ...base, belowPeak: "" })).rejects.toThrow();
    engine.close();
  });
});

describe("The floor through the HTTP host of the daemon", () => {
  it.each(["lease", "defer"])("marks the span of the host for a refusal of resources.%s, and the caller gets the code and the floor", async (name) => {
    const now = 10_000_000;
    const store = new Store(":memory:");
    const key: JobKey = { kind: "build", repo: "visuals", lock: "0123456789abcdef", filter: ".", warm: true, packages: 400, command: "pnpm -s build" };
    seedRun(store, "seed-run-0001", key, 803, now - 1000);
    const engine = new Engine({ sampler, store, now: () => now, sessionsDir: "/nowhere" });
    stops.push(() => engine.close());
    engine.tick();
    const capture = capturedContext();
    const deferred = new DeferredStarts({ leases: engine, launch: () => undefined, now: () => now, write: () => undefined });
    const token = "floor-test-token";
    const host = await startTestHost(resourceProcedures(engine, () => null, deferred), token);
    stops.push(host.stop);
    const connection = connectTo({ pid: process.pid, endpoint: host.endpoint, token, startedAt: new Date(0).toISOString() }, {});
    const request = { holder: "visuals", job: "visuals bundle retry", amounts: { memory: 500 }, key };
    const input = name === "lease" ? request : { ...request, log: "/nowhere/job.log", start: { args: [], cwd: "/nowhere", env: {}, waitMs: 60_000 } };
    const failure = await connection.call(["resources", name], input).then(() => null, (error: unknown) => error);
    expect(isPeakFloorRefusal(failure)).toBe(true);
    expect((failure as Error).message).toContain("below the floor of 884 MB");

    const spans = await capture.spans();
    const server = spans.filter((span) => span.name === `resources.${name}` && span.kind === SpanKind.SERVER);
    expect(server).toHaveLength(1);
    // The span keeps its error status. The mark tells a reader that it is no fault.
    expect(server[0]?.status.code).toBe(SpanStatusCode.ERROR);
    expect(server[0]?.attributes[EXPECTED_REFUSAL_ATTRIBUTE]).toBe(true);
    // The decision below it has the code of the refusal, and no error status.
    const decisions = spans.filter((span) => span.name === LEASE_DECISION_SPAN);
    expect(decisions.map((span) => [span.parentSpanContext?.spanId, span.attributes[LEASE_REFUSAL_ATTRIBUTE], span.status.code])).toEqual([
      [server[0]?.spanContext().spanId, "PEAK_FLOOR", SpanStatusCode.UNSET],
    ]);
  });
});

describe("headroom run against the floor (H215)", () => {
  it("does not start a job below the floor, in the foreground or detached, and starts it with a reason", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-floor-run-"));
    dirs.push(home);
    const cli = join(import.meta.dirname, "cli.ts");
    const env = { ...ENV, HEADROOM_HOME: home };
    const proof = join(home, "ran.txt");
    const argv = [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(proof)}, "ran")`];
    // The run of the case: the same command used 803 MB at its peak. The client gives this key to this command in this folder.
    const key = keyOfRun(argv, home);
    expect(key).not.toBeNull();
    const seed = new Store(join(home, "headroom.db"));
    seedRun(seed, "seed-run-0001", key as JobKey, 803, Date.now() - 60_000);
    seed.close();
    const headroom = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", cwd: home, timeout: 30_000 });
    const daemonLog = join(home, "daemon.log");
    let daemon: TestDaemon | null = null;
    let step = "the daemon starts";
    try {
      daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "1"], log: daemonLog });
      step = "a foreground job below the floor";
      const foreground = headroom("run", "--mem", "500m", "--job", "retry", "--holder", "visuals", "--", ...argv);
      expect(foreground.status).toBe(75);
      // H261: the line starts with the refusal, and no text has the form of a lease id.
      expect(foreground.stderr).toMatch(/^headroom: refused: /m);
      expect(foreground.stderr).not.toMatch(/lease [0-9a-f]{8}/);
      expect(foreground.stderr).toContain("The lease of 500 MB is below the floor of 884 MB for this command.");
      expect(foreground.stderr).toContain("used 803 MB at its peak");
      step = "a detached job below the floor";
      const detached = headroom("run", "--detach", "--mem", "500m", "--job", "retry detached", "--holder", "visuals", "--", ...argv);
      expect(detached.status).toBe(75);
      expect(detached.stderr).toMatch(/^headroom: refused: .*below the floor of 884 MB/m);
      expect(detached.stderr).not.toMatch(/lease [0-9a-f]{8}/);
      const status = JSON.parse(headroom("status", "--json").stdout) as { leases: unknown[] };
      expect(status.leases).toHaveLength(0);
      expect(existsSync(proof)).toBe(false);
      step = "an empty reason";
      expect(headroom("run", "--mem", "500m", "--below-peak", " ", "--holder", "visuals", "--", ...argv).status).toBe(2);
      step = "a job below the floor with a reason";
      const below = headroom("run", "--mem", "500m", "--below-peak", "a smaller input", "--job", "retry reason", "--holder", "visuals", "--", ...argv);
      expect(below.status).toBe(0);
      expect(readFileSync(proof, "utf8")).toBe("ran");
    } catch (error) {
      const said = existsSync(daemonLog) ? readFileSync(daemonLog, "utf8").slice(-2000) : "no output";
      throw new Error(`Step: ${step}. Daemon exit code: ${String(daemon?.child.exitCode ?? null)}. Daemon output: ${said}`, { cause: error });
    } finally {
      await daemon?.stop();
    }
  }, 90_000);
});
