import { Engine, Store, type JobLimits, type ScopeStep } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { createLinuxJob } from "../../core/src/cgroup.ts";
import { fakeHost, type FakeOptions } from "../../core/src/fixtures/cgroup-host.ts";
import { resourceProcedures } from "./procedures.ts";
import { ScopeSteps, ScopeStepsInput, SCOPE_STEPS_MAX } from "./scope-steps.ts";
import { SCOPE_COMMAND_METRIC, SCOPE_DISK_ATTRIBUTE, SCOPE_FAILED_EVENT, SCOPE_KIND_ATTRIBUTE, SCOPE_OPERATION_ATTRIBUTE, SCOPE_REFUSAL_ATTRIBUTE, SCOPE_START_SPAN, SCOPE_STARTS_METRIC } from "./scope-telemetry.ts";
import { startTelemetry } from "./telemetry.ts";

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function starts the telemetry of the daemon with a capture. */
function capturing() {
  const capture = captureTelemetry({ sdk: "external" });
  const telemetry = startTelemetry({
    version: "0.0.0-test",
    env: {},
    spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
    meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
    loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
  });
  stops.push(() => telemetry.shutdown());
  return capture;
}

/** This function runs a lease on the fake Linux computer, and gives its steps to `resources.renew` and `resources.release`. */
async function runLease(options: FakeOptions, limits: JobLimits = { memoryMb: 100 }): Promise<string> {
  const engine = new Engine({
    sampler: {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      close: () => undefined,
    },
    store: new Store(":memory:"),
    sessionsDir: "/nowhere",
  });
  stops.push(() => engine.close());
  engine.tick();
  const procedures = resourceProcedures(engine);
  const call = <T>(name: string, input: unknown): Promise<T> => {
    const procedure = procedures.find((each) => each.path.join(".") === `resources.${name}`);
    const handler = procedure?.handler as unknown as (value: unknown, context: unknown) => Promise<T>;
    return trace.getTracer("test").startActiveSpan(`call ${name}`, async (span) => {
      try {
        return await handler(input, {});
      } finally {
        span.end();
      }
    });
  };
  const { id } = await call<{ id: string }>("lease", { holder: "test", job: "job", amounts: { memory: 100 }, pid: process.pid });
  const scope = new ScopeSteps();
  const job = await createLinuxJob(limits, fakeHost(options).host, (step) => scope.add(step)).catch(() => null);
  await scope.send((steps) => call("renew", { id, processes: 1, ...steps }));
  job?.capCpu(1250);
  await scope.send((steps) => call("release", { id, ...steps }));
  return id;
}

describe("the telemetry of the limits of a lease on Linux (H287)", () => {
  it("gives a span for the start of the scope and for each run of a program, in the trace of the call", async () => {
    const capture = capturing();
    const id = await runLease({});
    const spans = await capture.spans();
    const [start] = spans.filter((span) => span.name === SCOPE_START_SPAN);
    const [busctl] = spans.filter((span) => span.name === "busctl");
    const [systemctl] = spans.filter((span) => span.name === "systemctl");
    const renew = spans.find((span) => span.name === "call renew");
    const release = spans.find((span) => span.name === "call release");
    expect(start?.attributes).toEqual({ "headroom.lease.id": id, [SCOPE_KIND_ATTRIBUTE]: "scope", "headroom.scope.unit": "headroom-job-4242-lfls.scope" });
    expect(start?.parentSpanContext?.spanId).toBe(renew?.spanContext().spanId);
    expect(busctl?.kind).toBe(SpanKind.CLIENT);
    expect(busctl?.attributes).toEqual({
      "headroom.lease.id": id,
      "process.executable.name": "busctl",
      "process.exit.code": 0,
      "process.pid": 77,
      [SCOPE_OPERATION_ATTRIBUTE]: "StartTransientUnit",
    });
    expect(busctl?.parentSpanContext?.spanId).toBe(start?.spanContext().spanId);
    // The cap came after the start, so its span is a child of the call that brought it.
    expect(systemctl?.attributes[SCOPE_OPERATION_ATTRIBUTE]).toBe("set-property");
    expect(systemctl?.parentSpanContext?.spanId).toBe(release?.spanContext().spanId);
    // One read gives the points of all the metrics, and a second read has only the new ones.
    const metrics = await capture.metricPoints();
    const words = (name: string) => metrics.filter((point) => point.name === name).map((point) => point.attributes);
    expect(words(SCOPE_STARTS_METRIC)).toEqual([{ [SCOPE_KIND_ATTRIBUTE]: "scope" }]);
    expect(words(SCOPE_COMMAND_METRIC)).toEqual([
      { "process.executable.name": "busctl", [SCOPE_OPERATION_ATTRIBUTE]: "StartTransientUnit" },
      { "process.executable.name": "systemctl", [SCOPE_OPERATION_ATTRIBUTE]: "set-property" },
    ]);
    expect(await capture.logRecords()).toEqual([]);
  });

  it("gives the reason of a refusal in the count, in the span and in one log record", async () => {
    const capture = capturing();
    const id = await runLease({ busctl: { code: 1, err: "Failed to connect to bus: No medium found\nmore" } });
    const spans = await capture.spans();
    const start = spans.find((span) => span.name === SCOPE_START_SPAN);
    const words = { [SCOPE_KIND_ATTRIBUTE]: "scope", [SCOPE_REFUSAL_ATTRIBUTE]: "no-user-manager", "error.type": "no-user-manager" };
    expect(start?.status.code).toBe(SpanStatusCode.ERROR);
    expect(start?.attributes).toMatchObject(words);
    expect(spans.find((span) => span.name === "busctl")?.attributes).toMatchObject({ "process.exit.code": 1, "error.type": "command-failed" });
    expect((await capture.metricPoints()).filter((point) => point.name === SCOPE_STARTS_METRIC).map((point) => point.attributes)).toEqual([words]);
    const records = await capture.logRecords();
    expect(records.map((record) => [record.eventName, record.body, record.attributes?.["headroom.lease.id"], record.spanContext?.traceId])).toEqual([
      [
        SCOPE_FAILED_EVENT,
        "The lease runs without limits of its own: the user manager of systemd refused the scope (Failed to connect to bus: No medium found)",
        id,
        start?.spanContext().traceId,
      ],
    ]);
  });

  it.each([
    ["applied", {}, []],
    ["refused", { controllers: "cpu memory pids" }, ["The lease runs without its disk cap: the user manager of systemd has no io controller (Delegate= of user@.service)"]],
  ])("counts a disk cap that is %s, and logs only a refused one (H37)", async (state, options, bodies) => {
    const capture = capturing();
    await runLease(options, { disk: { path: "/srv/one", mbPerSecond: 50 } });
    expect((await capture.metricPoints()).filter((point) => point.name === SCOPE_STARTS_METRIC).map((point) => point.attributes)).toEqual([{ [SCOPE_KIND_ATTRIBUTE]: "scope", [SCOPE_DISK_ATTRIBUTE]: state }]);
    expect((await capture.logRecords()).map((record) => record.body)).toEqual(bodies);
  });

  it("gives a log record for a change of the limits that failed after the start", async () => {
    const capture = capturing();
    await runLease({ systemctl: 4 });
    expect((await capture.spans()).find((span) => span.name === "systemctl")?.status).toEqual({ code: SpanStatusCode.ERROR, message: "exit code 4" });
    expect((await capture.logRecords()).map((record) => record.body)).toEqual(["systemctl set-property failed: exit code 4"]);
  });
});

describe("the steps on their way to the daemon (H287)", () => {
  const step = (at: number): ScopeStep => ({ step: "command", program: "systemctl", operation: "set-property", at, ms: 1, exitCode: 0 });

  it("sends each step one time, and again only after a call that failed", async () => {
    const scope = new ScopeSteps();
    scope.add(step(1));
    await expect(scope.send(() => Promise.reject(new Error("no daemon")))).rejects.toThrow("no daemon");
    scope.add(step(2));
    expect(await scope.send(async (input) => input)).toEqual({ scope: [step(1), step(2)] });
    expect(await scope.send(async (input) => input)).toEqual({});
  });

  it("keeps a limit on the count and on the values of the steps", () => {
    const scope = new ScopeSteps();
    for (let at = 0; at < SCOPE_STEPS_MAX + 5; at += 1) scope.add(step(at));
    return scope.send(async ({ scope: steps = [] }) => {
      expect(steps).toHaveLength(SCOPE_STEPS_MAX);
      expect(ScopeStepsInput.safeParse(steps).success).toBe(true);
      expect(ScopeStepsInput.safeParse([...steps, step(1)]).success).toBe(false);
      expect(ScopeStepsInput.safeParse([{ ...step(1), program: "rm" }]).success).toBe(false);
    });
  });
});
