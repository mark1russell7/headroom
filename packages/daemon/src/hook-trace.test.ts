import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { metrics } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { HostFaceContext } from "@procedures/peer";
import { afterEach, describe, expect, it } from "vitest";
import { HOOK_PATH, hookFace, type HookFaceOptions } from "./hook-face.ts";
import { startTelemetry } from "./telemetry.ts";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const CALLER = "00f067aa0ba902b7";
const TRACEPARENT = `00-${TRACE}-${CALLER}-01`;
const REQUEST = `POST ${HOOK_PATH}`;

const stops: (() => unknown)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

/** The HTTP hook of the plugin in this repository. */
interface PluginHook {
  readonly headers: Readonly<Record<string, string>>;
  readonly allowedEnvVars?: readonly string[];
}
const config = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "plugins", "headroom", "hooks", "hooks.json"), "utf8")) as {
  hooks: { PreToolUse: { hooks: PluginHook[] }[] };
};
const hook = config.hooks.PreToolUse[0]?.hooks[0] ?? { headers: {} };

/**
 * This function gives the headers that Claude Code sends for the hook of the plugin. It replaces `$NAME` with the variable of
 * the session when `allowedEnvVars` has the name. An absent variable gives an empty value (measured with version 2.1.353).
 */
function headersOf(env: Readonly<Record<string, string>>): Record<string, string> {
  const value = (text: string): string => text.replace(/\$(\w+)/g, (_all, name: string) => ((hook.allowedEnvVars ?? []).includes(name) ? (env[name] ?? "") : ""));
  return Object.fromEntries(Object.entries(hook.headers).map(([name, text]) => [name, value(text)]));
}

/** The route of the hook under test, with its telemetry. */
interface Route {
  readonly capture: TelemetryCapture;
  /** This function sends one event with the headers of the plugin, and gives the body of the answer. */
  readonly call: (sessionId: string | undefined, env?: Readonly<Record<string, string>>) => Promise<string>;
  /** This function gives the count of the hook calls for each value of `headroom.hook.caller`. */
  readonly callers: () => Promise<Record<string, unknown>>;
}

/** This function starts the route with the telemetry of the daemon, or with no telemetry. */
async function route(options: Partial<HookFaceOptions> = {}, telemetry = true): Promise<Route> {
  const capture = captureTelemetry({ sdk: "external" });
  const reader = new TestReader();
  if (telemetry) {
    const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    stops.push(() => context.shutdown());
    metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
    stops.push(() => metrics.disable());
  }
  const face = hookFace({ status: () => null, ...options })({} as HostFaceContext);
  const server = createServer((req, res) => void face.handler?.(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  const call = async (sessionId: string | undefined, env: Record<string, string> = {}): Promise<string> => {
    const body = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git status" }, session_id: sessionId });
    const res = await fetch(`http://127.0.0.1:${port}${HOOK_PATH}`, { method: "POST", headers: { "content-type": "application/json", connection: "close", ...headersOf(env) }, body });
    expect(res.status).toBe(200);
    return res.text();
  };
  const callers = async (): Promise<Record<string, unknown>> => {
    const { resourceMetrics } = await reader.collect();
    const counts: Record<string, unknown> = {};
    for (const metric of resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics)) {
      if (metric.descriptor.name !== "headroom.hook.calls") continue;
      for (const point of metric.dataPoints) counts[String(point.attributes["headroom.hook.caller"])] = point.value;
    }
    return counts;
  };
  return { capture, call, callers };
}

/** This function gives the spans of the requests, in the order of the calls. */
async function requests(capture: TelemetryCapture): Promise<Awaited<ReturnType<TelemetryCapture["spans"]>>> {
  return (await capture.spans()).filter((span) => span.name === REQUEST);
}

describe("the trace of a hook call and its session", () => {
  it("is a child of the span that the session gives in TRACEPARENT, through the headers of the plugin", async () => {
    const { capture, call, callers } = await route();
    expect(await call("s-shop", { TRACEPARENT })).toBe("{}");
    await call("s-shop", { TRACEPARENT });
    const spans = await requests(capture);
    expect(spans.map((span) => span.spanContext().traceId)).toEqual([TRACE, TRACE]);
    expect(spans.map((span) => span.parentSpanContext?.spanId)).toEqual([CALLER, CALLER]);
    expect(spans.map((span) => span.attributes["session.id"])).toEqual(["s-shop", "s-shop"]);
    expect(spans.flatMap((span) => span.links)).toEqual([]);
    expect(await callers()).toEqual({ parent: 2 });
  });

  it("links to the first call of its session when the session gives no TRACEPARENT, and keeps its own trace", async () => {
    const { capture, call, callers } = await route();
    for (const session of ["s-shop", "s-farm", "s-shop", "s-shop", "s-farm"]) await call(session);
    const spans = await requests(capture);
    const ids = spans.map((span) => span.spanContext());
    expect(new Set(ids.map((id) => id.traceId)).size).toBe(5);
    expect(spans.map((span) => span.links.map((link) => link.context.spanId))).toEqual([[], [], [ids[0]?.spanId], [ids[0]?.spanId], [ids[1]?.spanId]]);
    expect(spans[2]?.links[0]?.context.traceId).toBe(ids[0]?.traceId);
    expect(await callers()).toEqual({ root: 2, link: 3 });
  });

  it("does not take a TRACEPARENT that is not valid as a parent", async () => {
    const { capture, call } = await route();
    await call("s-shop", { TRACEPARENT: "not a traceparent" });
    await call("s-shop", { TRACEPARENT: `00-${"0".repeat(32)}-${CALLER}-01` });
    const spans = await requests(capture);
    expect(spans.map((span) => span.parentSpanContext)).toEqual([undefined, undefined]);
    expect(spans.map((span) => span.links.length)).toEqual([0, 1]);
  });

  it("has no link and no session with an event of no session, or with a session ID that is too long", async () => {
    const { capture, call, callers } = await route();
    for (const session of [undefined, undefined, "", "x".repeat(500), "x".repeat(500)]) await call(session);
    const spans = await requests(capture);
    expect(spans.flatMap((span) => span.links)).toEqual([]);
    expect(spans.map((span) => span.attributes["session.id"])).toEqual(Array(5).fill(undefined));
    expect(await callers()).toEqual({ none: 5 });
  });

  it("keeps the roots of a limited count of sessions, and forgets the session with the oldest call", async () => {
    const { capture, call } = await route({ sessionRoots: 2 });
    // "a" has a newer call than "b" when "c" comes, so "b" goes.
    for (const session of ["a", "b", "a", "c", "a", "b"]) await call(session);
    expect((await requests(capture)).map((span) => span.links.length)).toEqual([0, 0, 1, 0, 1, 0]);
  });

  it("gives the same answer when the daemon has no telemetry", async () => {
    const { capture, call } = await route({}, false);
    expect(await call("s-shop")).toBe("{}");
    expect(await call("s-shop")).toBe("{}");
    expect(await capture.spans()).toEqual([]);
  });
});
