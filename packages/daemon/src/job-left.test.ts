import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { Engine, EXITED_REASON, Store, type ClientStop, type Lease, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { CLIENT_END_ATTRIBUTE, CLIENT_END_EVENT, CLIENT_ENDS_METRIC, clientEnded, EndedClients, endLeftProcesses, LEFT_EVENT, LEFT_GRACE_MS, LEFT_LIMIT_MS, LEFT_PROCESSES_METRIC, LEFT_SPAN, type LeftIo } from "./job-left.ts";
import { leftText } from "./loan.ts";
import { resourceProcedures } from "./procedures.ts";
import { startTelemetry } from "./telemetry.ts";

const SELF = 7;

/** A process of the fake job: how many ms it lives after a signal, or `null` when it ignores the signal. */
interface FakeProcess {
  readonly term: number | null;
  readonly kill?: number | null;
  /** The process refuses each signal, as a process of another user does. */
  readonly refuses?: boolean;
}

/** This function gives a job with a fake clock. `later` starts a process at a time. */
function job(processes: Readonly<Record<number, FakeProcess>>, later: Readonly<Record<number, number>> = {}) {
  let now = 0;
  const ends = new Map<number, number>();
  const signals: string[] = [];
  const io: LeftIo = {
    kill(pid, signal) {
      const each = processes[pid];
      if (each === undefined || each.refuses === true) throw new Error("EPERM");
      signals.push(`${signal} ${pid} at ${now}`);
      const after = signal === "SIGTERM" ? each.term : each.kill === undefined ? 0 : each.kill;
      if (after !== null) ends.set(pid, Math.min(ends.get(pid) ?? Infinity, now + after));
    },
    sleep: async (ms) => void (now += ms),
    now: () => now,
  };
  const pids = (): number[] => [SELF, ...Object.keys(processes).map(Number).filter((pid) => (later[pid] ?? 0) <= now && (ends.get(pid) ?? Infinity) > now)];
  return { signals, now: () => now, end: () => endLeftProcesses(pids, SELF, io) };
}

describe("the end of the processes that a command left", () => {
  it("ends at once with no process, and sends no signal to the client", async () => {
    const { end, now, signals } = job({});
    expect(await end()).toEqual({ stopped: 0, forced: 0, alive: 0 });
    expect(now()).toBe(0);
    expect(signals).toEqual([]);
  });

  it("sends one SIGTERM to each process, and waits for its end", async () => {
    const { end, now, signals } = job({ 20: { term: 0 }, 30: { term: 450 } });
    expect(await end()).toEqual({ stopped: 2, forced: 0, alive: 0 });
    expect(signals).toEqual(["SIGTERM 20 at 0", "SIGTERM 30 at 0"]);
    expect(now()).toBe(500);
  });

  it("sends SIGKILL after the grace time to a process that ignores SIGTERM", async () => {
    const { end, now, signals } = job({ 20: { term: 100 }, 30: { term: null } });
    expect(await end()).toEqual({ stopped: 2, forced: 1, alive: 0 });
    expect(signals).toEqual(["SIGTERM 20 at 0", "SIGTERM 30 at 0", `SIGKILL 30 at ${LEFT_GRACE_MS}`]);
    expect(now()).toBe(LEFT_GRACE_MS);
  });

  it("stops a process that starts during the stop", async () => {
    const { end, signals } = job({ 20: { term: 300 }, 40: { term: 0 } }, { 40: 200 });
    expect(await end()).toEqual({ stopped: 2, forced: 0, alive: 0 });
    expect(signals).toEqual(["SIGTERM 20 at 0", "SIGTERM 40 at 200"]);
  });

  it("ends at the time limit with a process that does not end, and counts it", async () => {
    const { end, now } = job({ 20: { term: null, kill: null } });
    expect(await end()).toEqual({ stopped: 1, forced: 1, alive: 1 });
    expect(now()).toBe(LEFT_LIMIT_MS);
  });

  it("does not count a process that refuses the signal, and does not wait for it", async () => {
    const { end, now } = job({ 20: { term: 0, refuses: true } });
    expect(await end()).toEqual({ stopped: 0, forced: 0, alive: 0 });
    expect(now()).toBe(0);
  });

  it("names SIGKILL and a process that did not end in the end line", () => {
    expect(leftText(2, 1, 0)).toBe(" It stopped 2 processes that the command left. SIGKILL was necessary for 1 process.");
    expect(leftText(3, 2, 1)).toBe(" It stopped 3 processes that the command left. SIGKILL was necessary for 2 processes. 1 process did not end.");
  });

  // Windows ends a process at SIGTERM, so only the other systems have a process that ignores it.
  it.skipIf(process.platform === "win32")("ends a real process that ignores SIGTERM, and keeps a process that is not in the job", { timeout: 30_000 }, async () => {
    const stubborn = "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000); process.send('ready')";
    const start = async (): Promise<ChildProcess> => {
      const child = spawn(process.execPath, ["-e", stubborn], { stdio: ["ignore", "ignore", "ignore", "ipc"], detached: true });
      await once(child, "message");
      return child;
    };
    const [left, other] = [await start(), await start()];
    try {
      const running = (child: ChildProcess): boolean => child.exitCode === null && child.signalCode === null;
      expect(await endLeftProcesses(() => (running(left) ? [process.pid, left.pid ?? 0] : [process.pid]), process.pid)).toEqual({ stopped: 1, forced: 1, alive: 0 });
      expect(left.signalCode).toBe("SIGKILL");
      expect(spawnSync("kill", ["-0", String(other.pid)]).status).toBe(0);
    } finally {
      left.kill("SIGKILL");
      other.kill("SIGKILL");
    }
  });
});

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

/** This function starts the telemetry of the daemon with a capture, and gives a read of the metric of the left processes. */
function capturing() {
  const capture = captureTelemetry({ sdk: "external" });
  const reader = new TestReader();
  const telemetry = startTelemetry({
    version: "0.0.0-test",
    env: {},
    spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
    meterProvider: (resource) => new MeterProvider({ resource, readers: [reader] }),
    loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
  });
  stops.push(() => telemetry.shutdown());
  const counts = async (name: string = LEFT_PROCESSES_METRIC): Promise<Record<string, unknown>> => {
    const { resourceMetrics } = await reader.collect();
    const metric = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).find((each) => each.descriptor.name === name);
    return Object.fromEntries((metric?.dataPoints ?? []).map((point) => [Object.values(point.attributes).join(" "), point.value]));
  };
  return { capture, counts };
}

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
  processes: () => [],
  close: () => undefined,
};

describe("the telemetry of the processes that a job left", () => {
  /** This function releases a lease with the counts of its client, in the span `call release`. */
  async function release(left: unknown): Promise<Lease> {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    stops.push(() => engine.close());
    engine.tick();
    const { id } = engine.request({ holder: "shop", job: "tests", amounts: { memory: 100 }, ttlMs: 60_000 });
    const procedure = resourceProcedures(engine).find((each) => each.path.join(".") === "resources.release");
    const input = (procedure?.input as unknown as { parse(value: unknown): unknown }).parse({ id, exitCode: 1, left });
    return trace.getTracer("test").startActiveSpan("call release", async (span) => {
      try {
        return await (procedure?.handler as unknown as (value: unknown, context: unknown) => Promise<Lease>)(input, {});
      } finally {
        span.end();
      }
    });
  }

  it("counts each process of a release by its end, on the span of the call too", async () => {
    const { capture, counts } = capturing();
    const lease = await release({ stopped: 4, forced: 1, alive: 0 });
    expect(await counts()).toEqual({ "client term": 3, "client kill": 1 });
    const span = (await capture.spans()).find((each) => each.name === "call release");
    expect(span?.attributes).toMatchObject({ "headroom.left.stopped": 4, "headroom.left.forced": 1, "headroom.left.alive": 0 });
    expect(lease.state).toBe("released");
    expect((await capture.logRecords()).filter((record) => record.eventName === LEFT_EVENT)).toEqual([]);
  });

  it("writes a log record in the trace of the call for a process that did not end", async () => {
    const { capture, counts } = capturing();
    const lease = await release({ stopped: 2, forced: 2, alive: 1 });
    expect(await counts()).toEqual({ "client kill": 1, "client alive": 1 });
    const [record] = (await capture.logRecords()).filter((each) => each.eventName === LEFT_EVENT);
    const span = (await capture.spans()).find((each) => each.name === "call release");
    expect(record?.body).toBe("1 process of a job did not end after the stop");
    expect(record?.attributes).toMatchObject({ "headroom.lease.id": lease.id, "headroom.left.alive": 1 });
    expect(record?.spanContext?.spanId).toBe(span?.spanContext().spanId);
  });

  it("counts nothing for a release with no left process", async () => {
    const { counts } = capturing();
    await release(undefined);
    expect(await counts()).toEqual({});
  });
});

describe("the end of a client that another process stopped", () => {
  const lease = (over: Partial<Lease> = {}): Lease => ({ id: "lease-1", holder: "shop", job: "shop e2e", state: "expired", reason: EXITED_REASON, grantedAt: 1, pid: 700, amounts: { memory: 1024 }, ...over }) as Lease;
  const LEFT: ClientStop = { unit: "headroom-job-700-a1.scope", pids: [701, 702] };

  /** This function gives the changed leases to the stop, and gives the clients that it stopped and the lines of the log. */
  async function change(leases: readonly Lease[], stop: (client: number | null) => Promise<readonly ClientStop[]> = async () => [LEFT]) {
    const clients: string[] = [];
    const lines: string[] = [];
    await new EndedClients({ stop: ({ pid, lease: id }) => (clients.push(`${id} ${pid}`), stop(pid)), log: (line) => lines.push(line) }).changed(leases);
    return { clients, lines };
  }

  it("stops what the client of a granted lease left, with a span, a count, a log record and a line", async () => {
    const { capture, counts } = capturing();
    const { clients, lines } = await change([lease()]);
    const text = "The client of the job shop e2e of shop (lease lease-1) ended with no release, so headroom stopped 2 processes that it left.";
    expect(clients).toEqual(["lease-1 700"]);
    expect(lines).toEqual([text]);
    expect(await counts()).toEqual({ "daemon kill": 2 });
    const [span] = (await capture.spans()).filter((each) => each.name === LEFT_SPAN);
    expect(span?.attributes).toEqual({ "headroom.lease.id": "lease-1", "process.pid": 700, "headroom.scope.unit": LEFT.unit, "headroom.left.forced": 2 });
    const records = (await capture.logRecords()).filter((each) => each.eventName === LEFT_EVENT);
    expect(records.map((each) => each.body)).toEqual([text]);
    expect(records[0]?.spanContext?.spanId).toBe(span?.spanContext().spanId);
  });

  it("records nothing for a client that left nothing", async () => {
    const { capture, counts } = capturing();
    expect((await change([lease()], async () => [])).lines).toEqual([]);
    expect(await counts()).toEqual({});
    expect((await capture.spans()).filter((each) => each.name === LEFT_SPAN)).toEqual([]);
  });

  it("counts how each client ended, and tells a zombie and a reused process ID in the log", async () => {
    const { capture, counts } = capturing();
    const over = { amounts: { memory: 2048 } };
    const { clients, lines } = await change([lease(over), lease({ ...over, id: "lease-2", pid: 800, clientEnd: "uncollected" }), lease({ ...over, id: "lease-3", pid: 900, clientEnd: "reused" })], async () => []);
    // The process 900 is not the client of the lease, so the stop gets only the lease and reads the job mark.
    expect(clients).toEqual(["lease-1 700", "lease-2 800", "lease-3 null"]);
    expect(lines).toEqual([
      "The client 800 of the job shop e2e of shop is a zombie, because its parent did not read its exit. headroom ended the lease lease-2 and its hold of 2048 MB.",
      "The client 900 of the job shop e2e of shop ended, and another process has its process ID. headroom ended the lease lease-3 and its hold of 2048 MB.",
    ]);
    expect(await counts(CLIENT_ENDS_METRIC)).toEqual({ gone: 1, uncollected: 1, reused: 1 });
    const records = (await capture.logRecords()).filter((each) => each.eventName === CLIENT_END_EVENT);
    expect(records.map((each) => each.body)).toEqual(lines);
    expect(records[0]?.attributes).toEqual({ "headroom.lease.id": "lease-2", "process.pid": 800, [CLIENT_END_ATTRIBUTE]: "uncollected", "headroom.lease.memory_mb": 2048 });
  });

  it("does not stop a job that waits, that released its lease, or whose lease ended for another reason", async () => {
    const others = [lease({ state: "granted" }), lease({ state: "released" }), lease({ grantedAt: null }), lease({ pid: null }), lease({ reason: "no heartbeat" })];
    expect(others.filter(clientEnded)).toEqual([]);
    expect((await change(others)).clients).toEqual([]);
  });

  it("stops what a cancel of a running job left, and does not count it as an end of a client", async () => {
    const { counts } = capturing();
    const { clients, lines } = await change([lease({ state: "cancelled", reason: "cancelled by shop" }), lease({ state: "cancelled", grantedAt: null })]);
    expect(clients).toEqual(["lease-1 700"]);
    expect(lines).toEqual(["A cancel ended the job shop e2e of shop (lease lease-1), so headroom stopped 2 processes that it left."]);
    expect(await counts()).toEqual({ "daemon kill": 2 });
    expect(await counts(CLIENT_ENDS_METRIC)).toEqual({});
  });

  it("puts a failure in the log and on the span, and continues with the next lease", async () => {
    const { capture } = capturing();
    const { clients, lines } = await change([lease(), lease({ id: "lease-2", pid: 800 })], async (client) => {
      if (client === 700) throw new Error("no read");
      return [LEFT];
    });
    expect(clients).toEqual(["lease-1 700", "lease-2 800"]);
    expect(lines[0]).toBe("The client of the job shop e2e of shop (lease lease-1) ended with no release, and the stop of its processes failed: no read.");
    const spans = (await capture.spans()).filter((each) => each.name === LEFT_SPAN);
    expect(spans.map((each) => each.status.code)).toEqual([SpanStatusCode.ERROR, SpanStatusCode.UNSET]);
    expect(spans.map((each) => each.attributes["error.type"])).toEqual(["system-call", undefined]);
  });

  it("gets the lease from the engine when the process of the client ends", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    stops.push(() => engine.close());
    const clients: (number | null)[] = [];
    const ended = new EndedClients({ stop: async ({ pid }) => (clients.push(pid), []), log: () => undefined });
    engine.onChange((changed) => void ended.changed(changed));
    engine.tick();
    expect(engine.request({ holder: "shop", job: "e2e", amounts: { memory: 100 }, pid: child.pid ?? 0 }).state).toBe("granted");
    engine.tick();
    expect(clients).toEqual([]);
    child.kill("SIGKILL");
    await once(child, "exit");
    engine.tick();
    expect(clients).toEqual([child.pid]);
  });
});
