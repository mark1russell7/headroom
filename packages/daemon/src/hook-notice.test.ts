import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { runInIncomingSpan } from "@mark1russell7/otel-ts/incoming-span";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { HOOK_PATH, hookVerdict, type HookNotice } from "./hook-face.ts";
import type { Status } from "./hook-rating.ts";
import { startTelemetry } from "./telemetry.ts";

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/**
 * This function starts the trace context of the daemon with the exporter of a capture. The context of the daemon keeps the
 * span of the request across each await of the hook, as in the daemon.
 */
function capturedContext(): TelemetryCapture {
  const capture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
  stops.push(async () => {
    await context.shutdown();
  });
  return capture;
}

const REQUEST = `POST ${HOOK_PATH}`;

const event = (command: unknown, sessionId?: string): string =>
  JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, ...(sessionId === undefined ? {} : { session_id: sessionId }) });

const free = (): Status => ({ free: { memory: 8000 }, leases: [] });

const NOTICE = "headroom: 2 jobs wait for the start cap of 1,000 a minute.";

describe("the notice of the start cap in the hook (H294)", () => {
  it("gives the notice of the session as additional context to a command that goes on, and marks the span", async () => {
    const capture = capturedContext();
    const asked: string[] = [];
    const notice = (sessionId: string): HookNotice | null => (asked.push(sessionId), sessionId === "s-shop" ? { kind: "start-cap", text: NOTICE } : null);
    const verdict = await runInIncomingSpan(REQUEST, {}, () => hookVerdict(event("git status", "s-shop"), { status: free, notice }));
    expect(verdict).toEqual({ code: 200, json: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: NOTICE } }) });
    // A session with no notice gets the usual answer.
    expect(await hookVerdict(event("git status", "s-quiet"), { status: free, notice })).toEqual({ code: 200, json: "{}" });
    // An event with no command gets the notice too. An event with no session gets none.
    expect(await hookVerdict(JSON.stringify({ tool_input: {}, session_id: "s-shop" }), { status: free, notice })).toMatchObject({ code: 200, json: expect.stringContaining("additionalContext") });
    expect(await hookVerdict(event("git status"), { status: free, notice })).toEqual({ code: 200, json: "{}" });
    expect(asked).toEqual(["s-shop", "s-quiet", "s-shop"]);
    const requests = (await capture.spans()).filter((span) => span.name === REQUEST);
    expect(requests.map((span) => span.attributes["headroom.hook.notice"])).toEqual(["start-cap"]);
  });

  it("keeps each refusal as it is and asks no notice for it", async () => {
    const asked: string[] = [];
    const notice = (sessionId: string): HookNotice | null => (asked.push(sessionId), { kind: "start-cap", text: NOTICE });
    const tight = await hookVerdict(event("pnpm exec vitest run", "s-shop"), { status: () => ({ free: { memory: 1200 }, leases: [] }), notice });
    expect(tight.json).toContain("permissionDecision");
    expect(tight.json).not.toContain("additionalContext");
    const native = async (): Promise<string | null> => "the path is too long";
    const refused = await hookVerdict(event("pnpm -v", "s-shop"), { status: free, native, notice });
    expect(refused.json).toContain("the path is too long");
    expect((await hookVerdict("{", { status: free, notice })).code).toBe(400);
    expect(asked).toEqual([]);
  });

  it("lets the command go on with no notice when the notice throws, and records the error on the span", async () => {
    const capture = capturedContext();
    const notice = (): HookNotice | null => {
      throw new Error("no engine");
    };
    const verdict = await runInIncomingSpan(REQUEST, {}, () => hookVerdict(event("git status", "s-shop"), { status: free, notice }));
    expect(verdict).toEqual({ code: 200, json: "{}" });
    const request = (await capture.spans()).find((span) => span.name === REQUEST);
    expect(request?.events.map((each) => each.name)).toEqual(["exception"]);
    expect(request?.attributes["headroom.hook.notice"]).toBeUndefined();
  });
});
