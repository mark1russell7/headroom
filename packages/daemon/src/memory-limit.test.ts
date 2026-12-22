import { Engine, Store } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import {
  LIMIT_REACHED_ATTRIBUTE,
  LIMIT_REACHED_EVENT,
  LIMIT_SOURCE_ATTRIBUTE,
  LIMITED_JOBS_METRIC,
  learnedLimitLine,
  learnedLimitMb,
  limitReachedLine,
  memoryLimitSource,
  type MemoryLimitAsk,
} from "./memory-limit.ts";
import { resourceProcedures } from "./procedures.ts";
import { startTelemetry } from "./telemetry.ts";

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function makes a daemon core on a store in memory, and calls its procedures in a span of their own. */
function daemon() {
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
    const handler = procedures.find((each) => each.path.join(".") === `resources.${name}`)?.handler as unknown as (value: unknown, context: unknown) => Promise<T>;
    return trace.getTracer("test").startActiveSpan(name, async (span) => {
      try {
        return await handler(input, {});
      } finally {
        span.end();
      }
    });
  };
  return { engine, call };
}

const AUTO: MemoryLimitAsk = { learned: true, limit: false, noLimit: false, loan: false, keep: false, suggestion: null };
const key = (command: string) => ({ kind: "test" as const, repo: "app", lock: "abc", filter: ".", warm: true, packages: 100, command });

describe("the memory limit of --mem auto (H177)", () => {
  it("needs the setting: a measured run gives no limit while the setting is off, and --limit and --loan do not need it", () => {
    const measured: MemoryLimitAsk = { ...AUTO, suggestion: { memoryMb: 512, rung: "job" } };
    expect(memoryLimitSource(measured)).toBe("learned");
    expect(memoryLimitSource({ ...measured, learned: false })).toBeNull();
    expect(memoryLimitSource({ ...measured, learned: false, limit: true })).toBe("option");
    expect(memoryLimitSource({ ...measured, learned: false, loan: true })).toBe("loan");
  });

  it("turns on after the first measured run of the job, and not before it", async () => {
    const { engine, call } = daemon();
    const ask = (job: string, command: string): MemoryLimitAsk => ({ ...AUTO, suggestion: engine.suggest(job, "tests", key(command)) });
    expect(memoryLimitSource(ask("unit", "pnpm test"))).toBeNull();
    const { id } = await call<{ id: string }>("lease", { holder: "tests", job: "unit", amounts: { memory: 1024 }, pid: process.pid, key: key("pnpm test") });
    await call("release", { id, peakMb: 600, usage: { peakMb: 600 }, exitCode: 0 });
    // The same job, and the same command with a new job name.
    expect(memoryLimitSource(ask("unit", "pnpm test"))).toBe("learned");
    expect(memoryLimitSource(ask("unit-2", "pnpm test"))).toBe("learned");
    // Another command of the same key gets the amount of the rung `key`. No run of the job itself measured it.
    const other = ask("e2e", "pnpm test:all");
    expect(other.suggestion).toMatchObject({ rung: "key", peakMb: 600 });
    expect(memoryLimitSource(other)).toBeNull();
  });

  it("gives the source of the limit from the options", () => {
    const suggestion = { memoryMb: 832, rung: "job" as const };
    expect(memoryLimitSource({ ...AUTO, suggestion })).toBe("learned");
    expect(memoryLimitSource({ ...AUTO, suggestion, noLimit: true })).toBeNull();
    expect(memoryLimitSource({ ...AUTO, suggestion, keep: true })).toBeNull();
    expect(memoryLimitSource({ ...AUTO, suggestion, loan: true })).toBe("loan");
    expect(memoryLimitSource({ ...AUTO, limit: true, loan: true })).toBe("option");
    expect(memoryLimitSource(AUTO)).toBeNull();
    for (const rung of ["repo", "fit", "kind"] as const) expect(memoryLimitSource({ ...AUTO, suggestion: { memoryMb: 832, rung } }), rung).toBeNull();
    expect(memoryLimitSource({ ...AUTO, suggestion: { memoryMb: null, rung: "none" } })).toBeNull();
    // A daemon before H78 gives no rung.
    expect(memoryLimitSource({ ...AUTO, suggestion: { memoryMb: 832 } })).toBe("learned");
  });

  it("takes the most of the amount, the granted lease and the claim", () => {
    expect(learnedLimitMb(832, undefined, null)).toBe(832);
    expect(learnedLimitMb(832, 1024, null)).toBe(1024);
    expect(learnedLimitMb(832, 832, 3072)).toBe(3072);
  });

  it("gives a line before the start and a line at the limit, with the next step", () => {
    expect(learnedLimitLine(832, (value) => `${value} MB`)).toBe("headroom: the job cannot use more than 832 MB, because its past runs give its memory (--mem auto). --no-limit: no hard limit.");
    expect(limitReachedLine("learned", 832)).toBe(
      "headroom: the job reached its memory limit, which --mem auto learned from its past runs. Ask for a larger lease, for example --mem 2g, or start it with --no-limit.",
    );
    expect(limitReachedLine("option", 200)).toBe("headroom: the job reached its memory limit. Ask for a larger lease, for example --mem 1g.");
  });

  it("counts the limited jobs by source and result, and gives a log record for a job at its limit", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const telemetry = startTelemetry({
      version: "0.0.0-test",
      spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
      meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
      loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
      env: {},
    });
    stops.push(() => telemetry.shutdown());
    const { call } = daemon();
    const ids: string[] = [];
    for (const reached of [false, true]) {
      const { id } = await call<{ id: string }>("lease", { holder: "tests", job: `job ${reached}`, amounts: { memory: 100 }, pid: process.pid });
      await call("release", { id, memoryLimit: { source: "learned", limitMb: 832, reached } });
      ids.push(id);
    }
    const words = [false, true].map((reached) => ({ [LIMIT_SOURCE_ATTRIBUTE]: "learned", [LIMIT_REACHED_ATTRIBUTE]: reached }));
    expect((await capture.metricPoints()).filter((point) => point.name === LIMITED_JOBS_METRIC).map((point) => point.attributes)).toEqual(words);
    const spans = (await capture.spans()).filter((span) => span.name === "release");
    expect(spans.map((span) => span.attributes)).toMatchObject(words);
    const records = (await capture.logRecords()).filter((record) => record.eventName === LIMIT_REACHED_EVENT);
    expect(records.map((record) => [record.body, record.attributes?.["headroom.lease.id"], record.spanContext?.spanId])).toEqual([
      ["The job reached its memory limit of 832 MB", ids[1], spans[1]?.spanContext().spanId],
    ]);
  });
});
