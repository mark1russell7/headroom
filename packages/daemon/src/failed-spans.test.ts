import { Engine, Store, SYSTEM_CALL, type JobKey, type Lease, type Sampler } from "@headroom/core";
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { AnyProcedure } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { resourceProcedures } from "./procedures.ts";
import { ERROR_CODE_ATTRIBUTE, inChildSpan, inChildSpanAsync, LEASE_DECISION_SPAN, LEASE_REFUSAL_ATTRIBUTE } from "./spans.ts";
import { startTelemetry } from "./telemetry.ts";

const NOW = 10_000_000;
const KEY: JobKey = { kind: "build", repo: "visuals", lock: "0123456789abcdef", filter: ".", warm: true, packages: 400, command: "pnpm -s build" };

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
  processes: () => [],
  close: () => undefined,
};

const stops: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function starts the context of the traces with the exporter of a capture, and stops it after the test. */
function capturedContext(): TelemetryCapture {
  const capture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
  stops.push(() => context.shutdown());
  return capture;
}

/** This function gives the procedures of an engine whose store has one run of `KEY` with a peak of 803 MB. */
function proceduresWithRun(): AnyProcedure[] {
  const store = new Store(":memory:");
  const run = { id: "seed-run-0001", holder: "visuals", job: "visuals bundle", amounts: { memory: 900 }, priority: 0, pid: null, ttlMs: 60_000, state: "released" };
  store.saveLease({ ...run, requestedAt: NOW - 3000, grantedAt: NOW - 2900, endedAt: NOW - 1000, heartbeatAt: 0, reason: null, peakMb: 803, exitCode: 0 } as Lease);
  store.saveLeaseKey(run.id, KEY, { mb: null, rung: "none", runs: 0, peakMb: null }, { ms: 1000, from: "all", runs: 0 });
  const engine = new Engine({ sampler, store, now: () => NOW, sessionsDir: "/nowhere" });
  stops.push(() => engine.close());
  engine.tick();
  return resourceProcedures(engine);
}

/** This function runs `work` in the span of a caller, as the host of a call does. */
async function inCaller<T>(work: () => T | Promise<T>): Promise<T> {
  return trace.getTracer("test").startActiveSpan("caller", async (span) => {
    try {
      return await work();
    } finally {
      span.end();
    }
  });
}

/** This function asks for a lease through the procedure `resources.lease`. */
async function lease(input: Record<string, unknown>): Promise<Lease> {
  const procedure = proceduresWithRun().find((each) => each.path.join(".") === "resources.lease");
  if (procedure === undefined) throw new Error("no procedure resources.lease");
  const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse({ holder: "visuals", job: "visuals bundle", key: KEY, ...input });
  return inCaller(() => (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<Lease>)(parsed, {}));
}

/** This function gives the only span with this name. */
async function spanOf(capture: TelemetryCapture, name: string) {
  const spans = (await capture.spans()).filter((span) => span.name === name);
  expect(spans).toHaveLength(1);
  return spans[0]!;
}

describe("the span of a decision that throws", () => {
  it("gives a refusal of the peak floor its code and no error status", async () => {
    const capture = capturedContext();
    await expect(lease({ amounts: { memory: 500 } })).rejects.toMatchObject({ code: "PEAK_FLOOR" });
    const span = await spanOf(capture, LEASE_DECISION_SPAN);
    expect(span.attributes[LEASE_REFUSAL_ATTRIBUTE]).toBe("PEAK_FLOOR");
    expect(span.attributes["error.type"]).toBeUndefined();
    expect(span.status.code).not.toBe(SpanStatusCode.ERROR);
  });

  it("gives a wrong request the kind and the text of its error", async () => {
    const capture = capturedContext();
    const failure = await lease({ amounts: { memory: 900 }, when: ["no-such-condition"] }).then(() => null, (error: unknown) => error as Error);
    expect(failure).toBeInstanceOf(Error);
    const span = await spanOf(capture, LEASE_DECISION_SPAN);
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes).toMatchObject({ "error.type": "invalid", [ERROR_CODE_ATTRIBUTE]: "BAD_CONDITION", "exception.message": failure!.message });
    expect(span.attributes[LEASE_REFUSAL_ATTRIBUTE]).toBeUndefined();
  });

  it("takes the kind of an error first, then its code and its name, and gives no free text as the kind", async () => {
    const capture = capturedContext();
    const thrown: [string, unknown, string][] = [
      ["kind", withErrorKind(Object.assign(new Error("no user manager"), { code: "NO_USER" }), SYSTEM_CALL), "system-call"],
      ["system", Object.assign(new Error("no space"), { code: "ENOSPC" }), "exhausted"],
      ["cause", new Error("no store", { cause: withErrorKind(new Error("x"), "corrupt") }), "corrupt"],
      ["code", Object.assign(new Error("the database is locked"), { code: "ERR_SQLITE_ERROR" }), "ERR_SQLITE_ERROR"],
      ["name", new RangeError("too large"), "RangeError"],
      ["free code", Object.assign(new Error("x"), { code: "lease 12 of visuals" }), "Error"],
      ["no error", "a text", "_OTHER"],
    ];
    for (const [name, error] of thrown) {
      await inCaller(() => inChildSpanAsync(name, {}, () => Promise.reject(error))).catch(() => undefined);
      await inCaller(() => inChildSpan(`${name} now`, {}, () => { throw error; })).catch(() => undefined);
    }
    for (const [name, , kind] of thrown) {
      expect((await spanOf(capture, name)).attributes["error.type"]).toBe(kind);
      expect((await spanOf(capture, `${name} now`)).attributes["error.type"]).toBe(kind);
    }
  });
});
