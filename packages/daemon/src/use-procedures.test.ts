import { Engine, Store, type ProcessInfo, type Sampler, type TreePeak } from "@headroom/core";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { peaksCommand } from "./peaks-cli.ts";
import { resourceProcedures } from "./procedures.ts";
import { startTelemetry } from "./telemetry.ts";
import { USE_READING_SPAN, USE_READINGS_METRIC } from "./use-procedures.ts";

const row = (pid: number, ppid: number, workingMb: number, peakMb: number): ProcessInfo => ({ pid, ppid, name: `p${pid}`, privateMb: workingMb, workingMb, peakMb });

/** This function gives an engine over a fake table of processes and a fake clock. */
function engineOver(list: readonly ProcessInfo[]): Engine {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 32_000, availableMb: 16_000, commitMb: 20_000, commitLimitMb: 64_000, kernelPagedMb: 0, kernelNonpagedMb: 0 }),
    processes: () => [...list],
    close: () => undefined,
  };
  const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => 1_000_000, sessionsDir: "/nowhere" });
  engine.tick();
  return engine;
}

/** This function calls a procedure of the daemon through its schema, in a span as the host gives it. */
async function call<T>(engine: Engine, path: string, input: unknown): Promise<T> {
  const procedure = resourceProcedures(engine).find((each) => each.path.join(".") === path);
  if (procedure === undefined) throw new Error(`no procedure ${path}`);
  const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
  return trace.getTracer("test").startActiveSpan("caller", async (span) => {
    try {
      return await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {});
    } finally {
      span.end();
    }
  });
}

describe("the readings of the real use", () => {
  let capture: TelemetryCapture;
  let context: ReturnType<typeof startTelemetry>;
  beforeAll(() => {
    capture = captureTelemetry({ sdk: "external" });
    context = startTelemetry({
      version: "0.0.0-test",
      spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
      meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
      env: {},
    });
  });
  afterAll(async () => context.shutdown());

  it("gives the peak of a tree through the schema, with one span and one count", async () => {
    const engine = engineOver([row(10, 1, 100, 480), row(11, 10, 50, 2700)]);
    try {
      const peak = await call<TreePeak | null>(engine, "resources.processPeak", { pid: 10 });
      expect(peak).toMatchObject({ root: { pid: 10, peakMb: 480 }, sumMb: 3180 });
      expect(await call(engine, "resources.processPeak", { pid: 99 })).toBeNull();
      await expect(call(engine, "resources.processPeak", { pid: 0 })).rejects.toThrow();
      const spans = (await capture.spans()).filter((each) => each.name === USE_READING_SPAN);
      expect(spans.map((each) => each.attributes)).toEqual([
        { "headroom.use.reading": "process_peak", "headroom.use.result": "found", "headroom.use.rows": 2 },
        { "headroom.use.reading": "process_peak", "headroom.use.result": "empty", "headroom.use.rows": 0 },
      ]);
      const counts = (await capture.metricPoints()).filter((point) => point.name === USE_READINGS_METRIC).map((point) => point.attributes["headroom.use.result"]);
      expect(counts.sort()).toEqual(["empty", "found"]);
    } finally {
      engine.close();
    }
  });

  it("marks a reading that fails on its span, and gives its error to the caller", async () => {
    const engine = engineOver([row(10, 1, 100, 480)]);
    engine.processPeak = () => {
      throw new Error("the read failed");
    };
    try {
      await expect(call(engine, "resources.processPeak", { pid: 10 })).rejects.toThrow("the read failed");
      const last = (await capture.spans()).filter((each) => each.name === USE_READING_SPAN).at(-1);
      expect(last?.status.code).toBe(2);
    } finally {
      engine.close();
    }
  });
});

describe("headroom peaks --pid", () => {
  const PEAK: TreePeak = {
    root: { pid: 10, name: "node", peakMb: 480, workingMb: 100 },
    processes: [{ pid: 11, name: "tsc", peakMb: 2700, workingMb: 50 }, { pid: 10, name: "node", peakMb: 480, workingMb: 100 }, { pid: 12, name: "sh", peakMb: null, workingMb: 1 }],
    sumMb: 3180,
    unknown: 1,
  };

  it("writes the peak of the process and of each process below it", async () => {
    const calls: unknown[][] = [];
    const out: string[] = [];
    const err: string[] = [];
    const output = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
    const connection = (answer: TreePeak | null): Connection => ({ call: async (...args: unknown[]) => (calls.push(args), answer) }) as unknown as Connection;
    expect(await peaksCommand(["--pid", "10"], connection(PEAK), output)).toBe(0);
    expect(calls).toEqual([[["resources", "processPeak"], { pid: 10 }]]);
    expect(out).toEqual([
      "The process 10 (node) used up to 480 MB in RAM since its start.",
      "Its tree has 3 live processes, and the sum of the peaks is 3.1 GB. 1 of them gave no peak.",
      "      PEAK       NOW       PID  NAME",
      "    2.6 GB     50 MB        11  tsc",
      "    480 MB    100 MB        10  node",
      "         -      1 MB        12  sh",
    ]);
    expect(await peaksCommand(["--pid", "99"], connection(null), output)).toBe(1);
    expect(await peaksCommand(["--pid", "x"], connection(PEAK), output)).toBe(1);
    expect(err).toEqual(["No process 99 runs.", "Not a process ID: x"]);
    expect(calls).toHaveLength(2);
  });
});
