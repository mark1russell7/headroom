import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { Engine, Store, turnId, WAITED_MAX_MS, type CycleBreak, type Lease, type Sampler } from "@headroom/core";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import type { AnyProcedure } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { CYCLE_BREAK_SPAN, CYCLES_METRIC, cycleTelemetry } from "./cycle-telemetry.ts";
import { NO_AMOUNTS_CODE, waitCommand } from "./outside-wait.ts";
import { resourceProcedures } from "./procedures.ts";
import { turnOption, waitedOption } from "./run-options.ts";
import { startTelemetry } from "./telemetry.ts";

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 2_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

/** This function makes an engine with 1000 MB of free room, and a connection that calls its procedures through their schemas. */
function daemon() {
  const store = new Store(":memory:");
  const engine = new Engine({ sampler, store, sessionsDir: "/nowhere", reserveMb: 1000 });
  stops.push(() => engine.close());
  const procedures = resourceProcedures(engine);
  const connection: Connection = {
    endpoint: "http://127.0.0.1:0",
    call: async <T>(path: readonly string[], input: unknown): Promise<T> => {
      const procedure = procedures.find((each) => each.path.join(".") === path.join(".")) as AnyProcedure;
      const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
      return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {})) as T;
    },
  };
  const lease = (job: string, amounts: Record<string, number>, more: object = {}): Promise<Lease> => connection.call<Lease>(["resources", "lease"], { holder: "h", job, amounts, ttlMs: 600_000, ...more });
  return { engine, store, connection, lease };
}

describe("headroom wait", () => {
  it("gives back the memory of the lease while the command runs, and returns when the lease has it again", async () => {
    const { engine, store, connection, lease } = daemon();
    const merge = await lease("merge", { memory: 800 });
    const test = await lease("test", { memory: 700 });
    expect([merge.state, test.state]).toEqual(["granted", "waiting"]);
    const lines: string[] = [];
    let during: Lease | undefined;
    const run = async (): Promise<number> => {
      during = engine.get(merge.id);
      // The other job runs in the wait, and the store has the state for a restart.
      expect(engine.get(test.id)?.state).toBe("granted");
      expect(store.lease(merge.id)?.gaveBack).toMatchObject({ why: "wait", reason: "the CI run" });
      setTimeout(() => engine.release(test.id, "done"), 50);
      return 7;
    };
    expect(await waitCommand(["--for", "the CI run", "--", "gh", "run", "watch"], connection, { run, lease: merge.id, say: (line) => void lines.push(line) })).toBe(7);
    expect(during?.gaveBack?.ids).toEqual(["memory"]);
    // The command returns only after the other job ended.
    expect(engine.get(test.id)?.state).toBe("released");
    expect(engine.get(merge.id)).not.toHaveProperty("gaveBack");
    expect(lines).toEqual(["headroom: the lease gave back its memory while the job waits for the CI run."]);
  });

  it("gives its own exit code when the memory does not come back in time", async () => {
    const { engine, connection, lease } = daemon();
    const merge = await lease("merge", { memory: 800 });
    await lease("test", { memory: 700 });
    const code = await waitCommand(["--wait", "1s", "--", "true"], connection, { run: async () => 0, lease: merge.id, say: () => undefined });
    expect(code).toBe(NO_AMOUNTS_CODE);
    expect(engine.get(merge.id)?.gaveBack).toMatchObject({ ended: true });
  });

  it("runs the command with no lease, with no daemon and with an unknown lease, and refuses no command", async () => {
    const { connection } = daemon();
    const lines: string[] = [];
    const options = { run: async () => 3, say: (line: string) => void lines.push(line) };
    expect(await waitCommand(["--", "x"], null, { ...options, lease: "l1" })).toBe(3);
    expect(await waitCommand(["--", "x"], connection, { ...options, lease: "none" })).toBe(3);
    expect(await waitCommand([], connection, options)).toBe(2);
    expect(lines.join("\n")).toContain("the daemon does not run");
    expect(lines.join("\n")).toContain("the lease keeps its amounts in the wait");
  });
});

describe("the options --turn and --waited of headroom run", () => {
  it("reads the turns and the age of the wait, and gives an error for a wrong value", () => {
    expect(turnOption(undefined)).toEqual({ ids: [] });
    expect(turnOption(["Owner/Repo", "owner/repo"])).toEqual({ ids: ["turn:owner/repo"] });
    expect(turnOption(["two words"])).toEqual({ error: expect.stringContaining("--turn needs a name") });
    expect(waitedOption(undefined)).toBeNull();
    expect(waitedOption("12m")).toBe(720_000);
    expect(waitedOption("90h")).toBe(WAITED_MAX_MS);
    expect(waitedOption("long")).toEqual({ error: expect.stringContaining("--waited needs a time") });
  });

  it("keeps the turn and the age on the lease and in the store", async () => {
    const { store, lease } = daemon();
    const first = await lease("merge 1", { [turnId("owner/repo")]: 1, memory: 100 });
    const second = await lease("merge 2", { [turnId("owner/repo")]: 1, memory: 100 }, { waitedMs: 60_000 });
    expect([first.state, second.state]).toEqual(["granted", "waiting"]);
    expect(store.lease(second.id)).toMatchObject({ waitedMs: 60_000, amounts: { "turn:owner/repo": 1 } });
  });
});

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

describe("the end of a cycle of waits", () => {
  it("gives an alert, a trace and a count", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    stops.push(() => context.shutdown());
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    stops.push(() => provider.shutdown());
    const { engine, lease } = daemon();
    const cycles: CycleBreak[] = [];
    engine.onCycle((cycle) => void cycles.push(cycle));
    engine.onCycle(cycleTelemetry(provider.getMeter("test")));
    const gate = await lease("gate", { memory: 100 }, { claim: 800 });
    const queue = await lease("queue", { lock: 1 });
    await lease("take the lock", { lock: 1 }, { parent: gate.id });
    const inner = await lease("merge test", { memory: 900 }, { parent: queue.id });
    engine.tick();
    expect(cycles).toMatchObject([{ victim: gate.id, action: "gave-back" }]);
    expect(engine.get(inner.id)?.state).toBe("granted");
    expect(engine.alerts().active).toEqual([expect.objectContaining({ kind: "wait-cycle", severity: "warning", message: expect.stringContaining("leases waited for each other") })]);
    const spans = (await capture.spans()).filter((span) => span.name === CYCLE_BREAK_SPAN);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.parentSpanContext).toBeUndefined();
    expect(spans[0]?.attributes).toMatchObject({ "headroom.wait_cycle.action": "gave-back", "headroom.lease.id": gate.id });
    const { resourceMetrics } = await reader.collect();
    const points = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).filter((metric) => metric.descriptor.name === CYCLES_METRIC).flatMap((metric) => metric.dataPoints.map((point) => ({ value: point.value, attributes: point.attributes })));
    expect(points).toMatchObject([{ value: 1, attributes: { "headroom.wait_cycle.action": "gave-back" } }]);
  });
});
