import type { Engine, RemovalRecord } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { resourceProcedures } from "./procedures.ts";
import { REMOVAL_LOOK_METRIC, REMOVAL_SPAN, REMOVALS_METRIC, removalTelemetry } from "./removal-telemetry.ts";
import { startTelemetry } from "./telemetry.ts";

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

const OUTSIDE: RemovalRecord = {
  at: 1_800_000_000_000,
  pid: 400,
  command: "git worktree remove /w/t",
  tree: "/w/t",
  outcome: "outside",
  links: 2,
  outside: 1,
  shown: [{ path: "/w/t/node_modules", target: "/guard" }],
  complete: true,
  tookMs: 20,
  chain: [{ pid: 300, name: "node.exe", command: "node sweep.mjs" }],
  owner: "session:shop",
};
const NONE: RemovalRecord = { ...OUTSIDE, pid: 404, outcome: "none", links: 0, outside: 0, shown: [], chain: [], owner: null };

describe("the telemetry of the worktree removals", () => {
  it("gives a trace for each removal, an error for a link to the outside, and the counts by outcome", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    stops.push(() => context.shutdown());
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    stops.push(() => provider.shutdown());
    const record = removalTelemetry(provider.getMeter("test"));
    for (const each of [OUTSIDE, NONE]) record(each);

    const spans = (await capture.spans()).filter((span) => span.name === REMOVAL_SPAN);
    expect(spans.map((span) => [span.status.code, span.parentSpanContext])).toEqual([
      [SpanStatusCode.ERROR, undefined],
      [SpanStatusCode.UNSET, undefined],
    ]);
    expect(spans[0]?.status.message).toContain("/guard");
    expect(spans.map((span) => span.attributes["error.type"])).toEqual(["conflict", undefined]);
    expect(spans[0]?.attributes).toMatchObject({
      "process.pid": 400,
      "process.parent_pid": 300,
      "headroom.worktree_removal.tree": "/w/t",
      "headroom.worktree_removal.outcome": "outside",
      "headroom.worktree_removal.links": 2,
      "headroom.worktree_removal.links_outside": 1,
      "headroom.worktree_removal.owner": "session:shop",
    });
    const metrics = (await reader.collect()).resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
    const points = (name: string): unknown[] => metrics.filter((each) => each.descriptor.name === name).flatMap((each) => each.dataPoints.map((point) => [point.attributes["headroom.worktree_removal.outcome"], point.value]));
    expect(points(REMOVALS_METRIC)).toEqual([["outside", 1], ["none", 1]]);
    expect(points(REMOVAL_LOOK_METRIC)).toMatchObject([["outside", { count: 1, sum: 0.02 }], ["none", { count: 1 }]]);
  });

  it("gives the records as the procedure resources.worktreeRemovals", async () => {
    const engine = { worktreeRemovals: () => [OUTSIDE] } as unknown as Engine;
    const procedure = resourceProcedures(engine).find((each) => each.path.join(".") === "resources.worktreeRemovals");
    expect(await (procedure?.handler as unknown as (input: unknown, context: unknown) => Promise<RemovalRecord[]>)({}, {})).toEqual([OUTSIDE]);
  });
});
