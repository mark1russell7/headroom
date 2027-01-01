/**
 * The level of an arbiter for the canary (H336): the settings, the claim over HTTP, its trace, and its faults. A plan of
 * rigor-chaos is data, and rigor-proxy applies it to the connection between the canary and the arbiter.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BAD_ANSWER, BAD_SETTINGS, CANARY_TTL_MS } from "@headroom/core";
import { errorKind } from "@mark1russell7/otel-ts/error-kind";
import { faultPlanOf, type FaultPlan } from "@mark1russell7/rigor-chaos";
import { startFaultProxy } from "@mark1russell7/rigor-proxy";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { createProcedure, ServerError, zodAdapter, type AnyProcedure } from "@procedures/client";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Canary, CANARY_HOP_ATTRIBUTE, CANARY_HOP_SPAN, CANARY_OUTCOME_ATTRIBUTE, type CanaryHop, type CanaryReading } from "./canary.ts";
import { connectOpen, connectTo } from "./client.ts";
import { startTestDaemon } from "./fixtures/test-daemon.ts";
import { startTestHost } from "./fixtures/test-host.ts";
import { CANARY_REPOSITORY, canaryJobId, loadArbiter, parseArbiter, rackHop, type ClaimAnswer } from "./rack-claim.ts";
import { startTelemetry } from "./telemetry.ts";

const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

interface ClaimRequest {
  readonly repository: string;
  readonly jobId: number;
  readonly holder: string;
  readonly seconds: number;
}

/** An arbiter with the rule of a claim: one holder for each job id until the end of the term. It takes only the known holders. */
interface TestArbiter {
  readonly endpoint: string;
  readonly requests: ClaimRequest[];
  /** The trace of each call, from the span of the host. */
  readonly traces: (string | undefined)[];
  /** The claims by job id. The time is in milliseconds. */
  readonly claims: Map<number, { readonly holder: string; readonly until: number }>;
  readonly clock: { at: number };
}

const requestSchema = z.object({ repository: z.string(), jobId: z.number().int().positive(), holder: z.string(), seconds: z.number().int().positive() }).strict();

async function startArbiter(holders: readonly string[], answer?: (request: ClaimRequest) => unknown): Promise<TestArbiter> {
  const made: Omit<TestArbiter, "endpoint"> = { requests: [], traces: [], claims: new Map(), clock: { at: 1_000_000 } };
  const take = createProcedure()
    .path(["claims", "take"])
    .input(zodAdapter<ClaimRequest>(requestSchema))
    .output(zodAdapter<unknown>(z.unknown()))
    .meta({ description: "Take a claim", args: [], output: "json", effects: { reads: ["claims"], writes: ["claims"], destructive: false, idempotent: true } })
    .handler(async (request: ClaimRequest): Promise<unknown> => {
      made.requests.push(request);
      made.traces.push(trace.getActiveSpan()?.spanContext().traceId);
      if (answer !== undefined) return answer(request);
      if (!holders.includes(request.holder)) throw new ServerError("the arbiter does not know this holder", "FORBIDDEN");
      const now = made.clock.at;
      const claim = made.claims.get(request.jobId);
      if (claim !== undefined && claim.holder !== request.holder && claim.until > now) return { granted: false, holder: claim.holder, seconds: (claim.until - now) / 1000 } satisfies ClaimAnswer;
      made.claims.set(request.jobId, { holder: request.holder, until: now + request.seconds * 1000 });
      return { granted: true, holder: request.holder, seconds: request.seconds } satisfies ClaimAnswer;
    })
    .build() as AnyProcedure;
  const host = await startTestHost([take], null);
  stops.push(host.stop);
  return { ...made, endpoint: host.endpoint };
}

/** One target for each step. A round over HTTP on a busy computer can pass 1 second, so the tests of the outcome use 1 minute. */
const targets = (ms: number): { claim: number; grant: number; start: number; release: number } => ({ claim: ms, grant: ms, start: ms, release: ms });

function canaryOf(hops: readonly CanaryHop[]): { readonly canary: Canary; readonly alerts: Map<string, string> } {
  const alerts = new Map<string, string>();
  const canary = new Canary({ hops, log: () => undefined, note: (alert) => alerts.set(alert.id, alert.message), endNote: (id) => alerts.delete(id), targetsMs: targets(60_000) });
  stops.push(() => canary.stop());
  return { canary, alerts };
}

const one = async (canary: Canary): Promise<CanaryReading | undefined> => (await canary.round())[0];

describe("arbiter.json", () => {
  const text = (more: Record<string, unknown> = {}): string => JSON.stringify({ endpoint: "http://192.0.2.7:9470/api", holder: "canary-a", ...more });

  it("gives the endpoint and the holder", () => {
    expect(parseArbiter(text())).toEqual({ endpoint: "http://192.0.2.7:9470/api", holder: "canary-a" });
  });

  it.each(["ftp://192.0.2.7/api", "http://user:secret@192.0.2.7/api", "http://192.0.2.7/api?token=secret", "192.0.2.7"])("refuses the endpoint %s, and does not repeat it in the error", (endpoint) => {
    const loaded = loadArbiter("/a/arbiter.json", () => text({ endpoint }));
    expect(errorKind(loaded)).toEqual(BAD_SETTINGS);
    expect(String(loaded)).toContain("arbiter.json is not usable");
    expect(String(loaded)).not.toContain("secret");
  });

  it("is no level when the file is absent, and an error for a field that it does not know or an empty holder", () => {
    expect(loadArbiter(join(tmpdir(), "no-folder-of-headroom", "arbiter.json"))).toBeNull();
    expect(errorKind(loadArbiter("/a", () => text({ token: "x" })))).toEqual(BAD_SETTINGS);
    expect(errorKind(loadArbiter("/a", () => text({ holder: " " })))).toEqual(BAD_SETTINGS);
  });
});

describe("the claim of the canary at an arbiter over HTTP (H336)", () => {
  it("takes one claim in each round for its own job id, with a term that is longer than the time between two rounds", async () => {
    const arbiter = await startArbiter(["canary-a", "canary-b"]);
    const { canary } = canaryOf([rackHop({ endpoint: arbiter.endpoint, holder: "canary-a" })]);
    const other = canaryOf([rackHop({ endpoint: arbiter.endpoint, holder: "canary-b" })]).canary;
    expect(await one(canary)).toMatchObject({ hop: "rack", outcome: "ok", steps: { claim: expect.any(Number) }, heldMb: 0, problem: null, unheld: [] });
    arbiter.clock.at += 60_000;
    // The first claim has not ended, and its holder can take it again. The canary of another computer has another job id.
    expect((await one(canary))?.outcome).toBe("ok");
    expect((await one(other))?.outcome).toBe("ok");
    expect(arbiter.requests).toHaveLength(3);
    expect(arbiter.requests[0]).toEqual({ repository: CANARY_REPOSITORY, jobId: canaryJobId("canary-a"), holder: "canary-a", seconds: CANARY_TTL_MS / 1000 });
    expect(arbiter.claims.size).toBe(2);
  });

  it("counts as held when another holder has the claim, and goes through after the end of that term", async () => {
    const arbiter = await startArbiter(["canary-a"]);
    arbiter.claims.set(canaryJobId("canary-a"), { holder: "lost", until: arbiter.clock.at + 30_000 });
    const { canary, alerts } = canaryOf([rackHop({ endpoint: arbiter.endpoint, holder: "canary-a" })]);
    expect(await one(canary)).toMatchObject({ outcome: "held", heldMb: 0, heldSince: expect.any(Number), problem: "lost has the claim of the canary for 30 s" });
    // An arbiter grants no memory, so the alert and the reading count none.
    expect([...alerts]).toEqual([["canary:held:rack", "The canary did not go through the hop rack: lost has the claim of the canary for 30 s. Its claim counts as held."]]);
    arbiter.clock.at += 30_001;
    expect(await one(canary)).toMatchObject({ outcome: "ok", heldSince: null });
    expect(alerts.size).toBe(0);
  });

  it("tells a refusal from a silence, and does not take an answer of another form", async () => {
    const arbiter = await startArbiter([]);
    const refused = await one(canaryOf([rackHop({ endpoint: arbiter.endpoint, holder: "canary-a" })]).canary);
    expect(refused).toMatchObject({ outcome: "held", problem: expect.stringContaining("does not know this holder") });
    expect(refused?.problem).not.toContain("no answer");

    const strange = await startArbiter([], () => ({ granted: "yes" }));
    const hop = rackHop({ endpoint: strange.endpoint, holder: "canary-a" });
    expect(errorKind(await hop.take().catch((error: unknown) => error))).toEqual(BAD_ANSWER);

    const gone = await one(canaryOf([rackHop({ endpoint: "http://127.0.0.1:1/api", holder: "canary-a" })]).canary);
    expect(gone).toMatchObject({ outcome: "held", problem: expect.stringMatching(/^no answer: /) });
  });

  it("is slow when the claim runs past its target", async () => {
    let at = 0;
    const hop: CanaryHop = { name: "rack", holder: "a", take: async () => ((at += 1500), { granted: true, holder: "a", seconds: 90 }) };
    const canary = new Canary({ hops: [hop], now: () => at, log: () => undefined, note: () => undefined, endNote: () => undefined });
    stops.push(() => canary.stop());
    expect(await one(canary)).toMatchObject({ outcome: "slow", slow: ["claim"], steps: { claim: 1500 }, heldMb: 0 });
  });

  it("carries the trace of the round to the arbiter, and gives the hop a span with its result", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({
      version: "0.0.0-test",
      spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
      meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
      loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
      env: {},
    });
    stops.push(() => context.shutdown());
    const arbiter = await startArbiter(["canary-a"]);
    await one(canaryOf([rackHop({ endpoint: arbiter.endpoint, holder: "canary-a" })]).canary);
    const span = (await capture.spans()).find((each) => each.name === CANARY_HOP_SPAN);
    expect(span?.attributes).toMatchObject({ [CANARY_HOP_ATTRIBUTE]: "rack", [CANARY_OUTCOME_ATTRIBUTE]: "ok" });
    expect(arbiter.traces).toEqual([span?.spanContext().traceId]);
  });
});

describe("the claim of the canary under a fault plan", () => {
  /** This function makes a round through a proxy with the plan, and then a round on a new connection. The limit of a call is 2 seconds. */
  async function roundsWith(plan: FaultPlan): Promise<{ readonly reading: CanaryReading | undefined; readonly after: CanaryReading | undefined; readonly faults: number }> {
    const arbiter = await startArbiter(["canary-a"]);
    const proxy = await startFaultProxy({ target: { port: Number(new URL(arbiter.endpoint).port) }, plan, protocol: "tcp" });
    stops.push(() => proxy.close());
    const settings = { endpoint: `http://127.0.0.1:${proxy.port}/api`, holder: "canary-a" };
    const { canary } = canaryOf([rackHop(settings, connectOpen(settings.endpoint), 2000)]);
    const reading = await one(canary);
    return { reading, faults: proxy.records.length, after: await one(canary) };
  }

  it.each([
    ["cut", { kind: "cut" }],
    ["reset", { kind: "reset" }],
    ["stall", { kind: "stall", ms: 30_000 }],
  ] as const)("counts as held when a %s takes the answer, and the next round goes through", async (_name, fault) => {
    const { reading, after, faults } = await roundsWith(faultPlanOf([{ connection: 0, direction: "down", at: { byte: 20 }, ...fault }]));
    expect(faults).toBe(1);
    expect(reading).toMatchObject({ outcome: "held", heldSince: expect.any(Number) });
    expect(reading?.problem?.match(/no answer/g)?.length ?? 0).toBeLessThanOrEqual(1);
    expect(after).toMatchObject({ outcome: "ok", heldSince: null });
  }, 20_000);
});

describe("the arbiter of a real daemon (H336)", () => {
  const cli = join(import.meta.dirname, "cli.ts");

  async function hopsOf(settings: string): Promise<() => Promise<readonly CanaryReading[]>> {
    const home = mkdtempSync(join(tmpdir(), "headroom-rack-"));
    writeFileSync(join(home, "arbiter.json"), settings);
    const daemon = await startTestDaemon({ cli, home, env: { ...process.env, HEADROOM_HOME: home, HEADROOM_SETTINGS: home }, args: ["--reserve", "1", "--canary", "1s"] });
    stops.push(async () => {
      await daemon.stop();
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    });
    const connection = connectTo(daemon.discovery);
    return async () => (await connection.call<{ readonly hops: readonly CanaryReading[] }>(["resources", "canary"], {})).hops;
  }

  it("has the level rack after its own level, from arbiter.json", async () => {
    const arbiter = await startArbiter(["canary-a"]);
    const hops = await hopsOf(JSON.stringify({ endpoint: arbiter.endpoint, holder: "canary-a" }));
    await expect.poll(async () => (await hops()).map((each) => [each.hop, each.problem]), { timeout: 30_000, interval: 250 }).toEqual([["local", null], ["rack", null]]);
  }, 90_000);

  it("starts with a bad arbiter.json, and then its level rack is held with the cause", async () => {
    const hops = await hopsOf("{");
    await expect.poll(async () => (await hops()).map((each) => [each.hop, each.outcome === "held", each.problem?.includes("arbiter.json is not usable") ?? false]), { timeout: 30_000, interval: 250 }).toEqual([["local", false, false], ["rack", true, true]]);
  }, 90_000);
});
