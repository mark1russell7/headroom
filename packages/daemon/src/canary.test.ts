import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CANARY_EVERY_MS, CANARY_FIND_MS, CANARY_HOLDER, CANARY_MB, CANARY_QUIET_MS, CANARY_TTL_MS, Engine, Store, type Alert, type Lease, type Sampler } from "@headroom/core";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Canary,
  CANARY_FREED_EVENT,
  CANARY_HELD_EVENT,
  CANARY_HELD_METRIC,
  CANARY_HOP_ATTRIBUTE,
  CANARY_HOP_SPAN,
  CANARY_OUTCOME_ATTRIBUTE,
  CANARY_ROUND_SPAN,
  CANARY_ROUNDS_METRIC,
  CANARY_STEP_METRIC,
  CANARY_UNHELD_ENDED_EVENT,
  CANARY_UNHELD_EVENT,
  CANARY_UNHELD_METRIC,
  canaryProcedure,
  type CanaryDaemonHop,
  type CanaryHop,
  type CanaryOptions,
  type CanaryReading,
} from "./canary.ts";
import type { LinkReading } from "./room-link.ts";
import { connectTo } from "./client.ts";
import { startTestDaemon } from "./fixtures/test-daemon.ts";
import { resourceProcedures } from "./procedures.ts";
import { startTelemetry } from "./telemetry.ts";

// The canary over real brokers. Each call goes through the procedures of a daemon, with the input schema, as over HTTP.

const START = 1_000_000_000;
const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A clock that a test moves. */
interface Clock {
  at: number;
}

/** A level of the path: a real engine, and the call of its procedures. `broken` makes a named procedure fail or hang. */
interface Level {
  readonly engine: Engine;
  readonly hop: CanaryDaemonHop;
  readonly calls: string[];
  broken: { readonly name: string; readonly how: "refuse" | "hang" } | null;
  alive: Set<number>;
}

function level(name: string, clock: Clock, options: { readonly local?: boolean; readonly availableMb?: number } = {}): Level {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 16_000, availableMb: options.availableMb ?? 12_000, commitMb: 10_000, commitLimitMb: 40_000, kernelPagedMb: 100, kernelNonpagedMb: 100 }),
    processes: () => [],
    close: () => undefined,
  };
  const alive = new Set<number>();
  const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => clock.at, sessionsDir: "/nowhere" });
  stops.push(() => engine.close());
  engine.tick();
  const procedures = resourceProcedures(engine);
  const calls: string[] = [];
  const made: Level = {
    engine,
    calls,
    broken: null,
    alive,
    hop: {
      name,
      ...(options.local === false ? {} : { isAlive: (pid: number) => alive.has(pid) }),
      connect: () => ({
        call: async <T>(path: readonly string[], input: unknown): Promise<T> => {
          const operation = path.at(-1) ?? "";
          calls.push(operation);
          if (made.broken?.name === operation) {
            if (made.broken.how === "hang") return new Promise<T>(() => undefined);
            throw Object.assign(new Error("connect ECONNREFUSED"), { code: "NETWORK_ERROR" });
          }
          const procedure = procedures.find((each) => each.path.join(".") === path.join("."));
          if (procedure === undefined) throw new Error(`no procedure ${path.join(".")}`);
          const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
          return JSON.parse(JSON.stringify(await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {}))) as T;
        },
      }),
    },
  };
  return made;
}

interface Watched {
  readonly canary: Canary;
  readonly alerts: Map<string, Omit<Alert, "since">>;
  readonly lines: string[];
}

function canaryOf(levels: readonly Level[], clock: Clock, more: Partial<CanaryOptions> = {}): Watched {
  const alerts = new Map<string, Omit<Alert, "since">>();
  const lines: string[] = [];
  const canary = new Canary({ hops: levels.map((each) => each.hop), now: () => clock.at, callMs: 20, log: (line) => lines.push(line), note: (alert) => alerts.set(alert.id, alert), endNote: (id) => alerts.delete(id), ...more });
  stops.push(() => canary.stop());
  return { canary, alerts, lines };
}

/** This function gives the leases of the canary that are in the book. */
const canaryLeases = (engine: Engine): readonly Lease[] => engine.status().leases.filter((lease) => lease.holder === CANARY_HOLDER);

function capturedContext(): TelemetryCapture {
  const capture = captureTelemetry({ sdk: "external" });
  const context = startTelemetry({
    version: "0.0.0-test",
    spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
    meterProvider: (resource) => new MeterProvider({ resource, readers: [capture.metricReader] }),
    loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
    env: {},
  });
  stops.push(() => context.shutdown());
  return capture;
}

describe("the canary lease (H336)", () => {
  it("goes through each hop: the claim, the grant, the first heartbeat and the release, and leaves no lease", async () => {
    const clock = { at: START };
    const levels = [level("local", clock), level("host", clock, { local: false })];
    const { canary, alerts } = canaryOf(levels, clock);
    const round = await canary.round();
    expect(round.map((each) => [each.hop, each.outcome, each.heldMb, Object.keys(each.steps)])).toEqual([
      ["local", "ok", 0, ["claim", "grant", "start", "release"]],
      ["host", "ok", 0, ["claim", "grant", "start", "release"]],
    ]);
    for (const each of levels) {
      expect(each.calls).toEqual(["lease", "renew", "release", "status"]);
      expect(canaryLeases(each.engine)).toEqual([]);
    }
    expect(alerts.size).toBe(0);
    expect(canary.readings()).toEqual(round);
  });

  it("finds each lease that the lab leaves with no holder inside the set time, and no lease that has a holder (property)", async () => {
    const lost = fc.record({
      // The lab leaves the lease at a random time against the rounds. A long heartbeat limit keeps it in the book.
      afterMs: fc.integer({ min: 0, max: 3 * CANARY_EVERY_MS }),
      memory: fc.integer({ min: 1, max: 500 }),
      held: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(lost, { minLength: 1, maxLength: 4 }), async (plan) => {
        const clock = { at: START };
        const one = level("local", clock);
        const { canary } = canaryOf([one], clock);
        const leases = new Map<string, { readonly held: boolean; readonly leftAt: number }>();
        const foundAfter = new Map<string, number>();
        const waiting = [...plan].sort((a, b) => a.afterMs - b.afterMs);
        for (let at = START; at <= START + 3 * CANARY_EVERY_MS + CANARY_FIND_MS; at += CANARY_EVERY_MS) {
          for (let next = waiting[0]; next !== undefined && START + next.afterMs <= at; next = waiting[0]) {
            waiting.shift();
            clock.at = START + next.afterMs;
            const lease = one.engine.request({ holder: "lab", job: `job ${leases.size}`, amounts: { memory: next.memory }, ttlMs: 86_400_000 });
            expect(lease.state).toBe("granted");
            leases.set(lease.id, { held: next.held, leftAt: clock.at });
          }
          clock.at = at;
          for (const [id, lease] of leases) if (lease.held) one.engine.renew(id);
          one.engine.tick();
          const [reading] = await canary.round();
          for (const each of reading?.unheld ?? []) if (!foundAfter.has(each.leaseId)) foundAfter.set(each.leaseId, at - (leases.get(each.leaseId)?.leftAt ?? 0));
        }
        for (const [id, lease] of leases) {
          if (lease.held) expect(foundAfter.has(id)).toBe(false);
          else expect(foundAfter.get(id) ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(CANARY_FIND_MS);
        }
      }),
      { seed: seedOf("h336-lost-leases"), numRuns: 40 },
    );
  }, 60_000);

  it("finds a lease whose process ended only in the second round, because the broker ends such a lease at its next tick", async () => {
    const clock = { at: START };
    const one = level("local", clock);
    // The process of this test runs, so the broker keeps the lease. The machine of the canary says that it ended.
    const lease = one.engine.request({ holder: "lab", job: "server", amounts: { memory: 100 }, pid: process.pid });
    const { canary, alerts } = canaryOf([one], clock);
    expect((await canary.round())[0]?.unheld).toEqual([]);
    clock.at += CANARY_EVERY_MS;
    expect((await canary.round())[0]?.unheld).toMatchObject([{ leaseId: lease.id, cause: "process-ended", memoryMb: 100, foundAt: clock.at }]);
    expect([...alerts.keys()]).toEqual([`canary:unheld:local:${lease.id}`]);
    one.alive.add(process.pid);
    expect((await canary.round())[0]?.unheld).toEqual([]);
    expect(alerts.size).toBe(0);
  });

  it("does not compare a process of another machine", async () => {
    const clock = { at: START };
    const host = level("host", clock, { local: false });
    host.engine.request({ holder: "lab", job: "server", amounts: { memory: 100 }, pid: process.pid });
    const { canary } = canaryOf([host], clock);
    await canary.round();
    expect((await canary.round())[0]?.unheld).toEqual([]);
  });
});

describe("a hop with no answer counts as held (H336)", () => {
  it.each(["lease", "renew", "release", "status"].flatMap((name) => (["refuse", "hang"] as const).map((how) => ({ name, how }))))("the call $name with the fault $how", async ({ name, how }) => {
    const clock = { at: START };
    const one = level("local", clock);
    const { canary, alerts } = canaryOf([one], clock);
    one.broken = { name, how };
    expect((await canary.round())[0]).toMatchObject({ outcome: "held", heldMb: CANARY_MB, heldSince: START });
    expect([...alerts.values()]).toMatchObject([{ id: "canary:held:local", kind: "canary", mb: CANARY_MB }]);
    clock.at += CANARY_EVERY_MS;
    // The start of the held state stays while the hop gives no answer.
    expect((await canary.round())[0]).toMatchObject({ outcome: "held", heldSince: START });
    one.broken = null;
    clock.at += CANARY_EVERY_MS;
    expect((await canary.round())[0]).toMatchObject({ outcome: "ok", heldMb: 0, heldSince: null, problem: null });
    expect(canaryLeases(one.engine)).toEqual([]);
    expect(alerts.size).toBe(0);
  });

  it("a hop with no daemon, and a lease that stays in the book after its release", async () => {
    const clock = { at: START };
    const gone: Level = { ...level("host", clock), hop: { name: "host", connect: () => null } };
    expect((await canaryOf([gone], clock).canary.round())[0]).toMatchObject({ outcome: "held", problem: "no daemon is there" });
    const one = level("local", clock);
    const connect = one.hop.connect;
    // The daemon says that it released the lease, and it does not.
    let lies = true;
    const hop: CanaryDaemonHop = { ...one.hop, connect: () => ({ call: async <T>(path: readonly string[], input: unknown): Promise<T> => (lies && path.at(-1) === "release" ? ({} as T) : ((await connect()?.call<T>(path, input)) as T)) }) };
    const { canary } = canaryOf([{ ...one, hop }], clock);
    expect((await canary.round())[0]).toMatchObject({ outcome: "held", problem: "the lease of the canary is in the book after its release" });
    lies = false;
    // The next round releases the lease of the earlier round too.
    expect((await canary.round())[0]).toMatchObject({ outcome: "ok", heldMb: 0 });
    expect(canaryLeases(one.engine)).toEqual([]);
  });

  it("a lease of a canary whose daemon stopped ends at its heartbeat limit", () => {
    const clock = { at: START };
    const one = level("local", clock);
    one.engine.request({ holder: CANARY_HOLDER, job: "headroom canary", amounts: { memory: CANARY_MB }, ttlMs: CANARY_TTL_MS });
    clock.at += CANARY_TTL_MS + 1;
    one.engine.tick();
    expect(canaryLeases(one.engine)).toEqual([]);
  });

  it("a full queue is a wait and not a fault, and the canary takes its request back", async () => {
    const clock = { at: START };
    const full = level("local", clock, { availableMb: 500 });
    const { canary, alerts } = canaryOf([full], clock, { targetsMs: { claim: 1000, grant: 5, start: 1000, release: 1000 } });
    expect((await canary.round())[0]).toMatchObject({ outcome: "waiting", heldMb: 0, problem: null });
    expect(canaryLeases(full.engine)).toEqual([]);
    expect(alerts.size).toBe(0);
  });

  it("a step above its target makes the round slow", async () => {
    const clock = { at: START };
    const one = level("local", clock);
    const connect = one.hop.connect;
    const hop: CanaryDaemonHop = { ...one.hop, connect: () => ({ call: async <T>(path: readonly string[], input: unknown): Promise<T> => {
      if (path.at(-1) === "renew") clock.at += 1500;
      return (await connect()?.call<T>(path, input)) as T;
    } }) };
    const { canary } = canaryOf([{ ...one, hop }], clock);
    expect((await canary.round())[0]).toMatchObject({ outcome: "slow", slow: ["start"], steps: { claim: 0, start: 1500 } });
  });

  it("makes one round at a time", async () => {
    const clock = { at: START };
    const one = level("local", clock);
    const { canary } = canaryOf([one], clock);
    const [first, second] = [canary.round(), canary.round()];
    expect(second).toBe(first);
    await first;
    expect(one.calls.filter((name) => name === "lease")).toHaveLength(1);
    await canary.round();
    expect(one.calls.filter((name) => name === "lease")).toHaveLength(2);
  });
});

describe("the level of a host above a box (H336)", () => {
  const round = (more: Partial<LinkReading>): LinkReading => ({ parent: "node", box: "a", at: START, outcome: "settled", answerMs: 3, roundMs: 8, heardAt: START, problem: null, ...more });

  it("takes the canary through the link: a settled room is a grant, and a silent host holds it", async () => {
    const clock = { at: START };
    let next = round({});
    const hops: CanaryHop[] = [level("local", clock).hop, { name: "host", round: async () => next }];
    const { canary, alerts, lines } = canaryOf([], clock, { hops });
    expect((await canary.round())[1]).toMatchObject({ hop: "host", outcome: "ok", steps: { claim: 3, grant: 8 }, heldMb: 0, unheld: [] });
    next = round({ answerMs: 1500, roundMs: 2000 });
    expect((await canary.round())[1]).toMatchObject({ outcome: "slow", slow: ["claim"] });
    // The leases of the box hold more than its new limit. That is a wait for jobs, not a fault of the host.
    next = round({ outcome: "shrinking" });
    expect((await canary.round())[1]).toMatchObject({ outcome: "waiting", steps: { claim: 3 }, heldMb: 0 });
    expect(alerts.size).toBe(0);
    next = round({ outcome: "silent", answerMs: null, problem: "no answer" });
    expect((await canary.round()).map((each) => [each.hop, each.outcome, each.heldMb])).toEqual([["local", "ok", 0], ["host", "held", CANARY_MB]]);
    next = round({ outcome: "refused", problem: "the parent has no share for this box" });
    expect((await canary.round())[1]).toMatchObject({ outcome: "held", problem: "the parent has no share for this box" });
    expect([...alerts.keys()]).toEqual(["canary:held:host"]);
    next = round({});
    await canary.round();
    expect(alerts.size).toBe(0);
    expect(lines).toHaveLength(2);
  });
});

describe("the telemetry of the canary (H336)", () => {
  it("counts the rounds of its loop under the name of the loop", async () => {
    const capture = capturedContext();
    const clock = { at: START };
    const { canary } = canaryOf([level("local", clock)], clock);
    canary.start(10);
    await vi.waitFor(() => expect(canary.readings()).toHaveLength(1));
    const rounds = (await capture.metricPoints()).filter((point) => point.name === "loop.rounds");
    expect(rounds.map((point) => point.attributes)).toContainEqual({ "loop.name": "canary", "loop.lane": 0 });
  });

  it("gives a span for each hop, the time of each step, the rounds, the gauges and a record for each change", async () => {
    const capture = capturedContext();
    const clock = { at: START };
    const levels = [level("local", clock), level("host", clock, { local: false })];
    const lease = levels[0]?.engine.request({ holder: "lab", job: "lost", amounts: { memory: 100 }, ttlMs: 86_400_000 });
    const { canary, lines } = canaryOf(levels, clock);
    clock.at += CANARY_QUIET_MS + 1;
    const host = levels[1] as Level;
    host.broken = { name: "lease", how: "refuse" };
    await canary.round();

    const spans = await capture.spans();
    const round = spans.filter((span) => span.name === CANARY_ROUND_SPAN);
    const hops = spans.filter((span) => span.name === CANARY_HOP_SPAN);
    expect(round).toHaveLength(1);
    expect(hops.map((span) => [span.attributes[CANARY_HOP_ATTRIBUTE], span.attributes[CANARY_OUTCOME_ATTRIBUTE]]).sort()).toEqual([["host", "held"], ["local", "ok"]]);
    expect(hops.map((span) => [span.attributes[CANARY_HOP_ATTRIBUTE], span.attributes["error.type"]]).sort()).toEqual([["host", "unavailable"], ["local", undefined]]);
    for (const span of hops) expect(span.parentSpanContext?.spanId).toBe(round[0]?.spanContext().spanId);

    const { resourceMetrics } = await capture.metricReader.collect();
    const points = (name: string): readonly { readonly attributes: Record<string, unknown>; readonly value: unknown }[] => resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).find((metric) => metric.descriptor.name === name)?.dataPoints ?? [];
    expect(points(CANARY_STEP_METRIC)).toHaveLength(4);
    expect(points(CANARY_ROUNDS_METRIC).map((point) => [point.attributes[CANARY_HOP_ATTRIBUTE], point.attributes[CANARY_OUTCOME_ATTRIBUTE], point.value]).sort()).toEqual([["host", "held", 1], ["local", "ok", 1]]);
    const gauge = (name: string): Record<string, unknown> => Object.fromEntries(points(name).map((point) => [String(point.attributes[CANARY_HOP_ATTRIBUTE]), point.value]));
    expect(gauge(CANARY_HELD_METRIC)).toEqual({ host: CANARY_MB, local: 0 });
    expect(gauge(CANARY_UNHELD_METRIC)).toEqual({ host: 0, local: 1 });

    host.broken = null;
    levels[0]?.engine.release(lease?.id ?? "");
    await canary.round();
    const records = await capture.logRecords();
    expect(records.map((record) => record.eventName).filter((name) => name?.startsWith("headroom.canary")).sort()).toEqual([CANARY_FREED_EVENT, CANARY_HELD_EVENT, CANARY_UNHELD_ENDED_EVENT, CANARY_UNHELD_EVENT].sort());
    const trace = hops.map((span) => span.spanContext().traceId)[0];
    expect(records.filter((record) => record.eventName === CANARY_HELD_EVENT).map((record) => record.spanContext?.traceId)).toEqual([trace]);
    expect(lines).toHaveLength(4);
  });
});

describe("resources.canary", () => {
  it("gives the last round and the targets", async () => {
    const reading = { hop: "local" } as CanaryReading;
    const procedure = canaryProcedure(() => [reading]);
    expect(procedure.path).toEqual(["resources", "canary"]);
    expect(await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<unknown>)({}, {})).toMatchObject({ targetsMs: { claim: 1000 }, hops: [reading] });
  });
});

describe("the canary of a real daemon (H336)", () => {
  const cli = join(import.meta.dirname, "cli.ts");

  async function daemonOf(canary: string): Promise<{ read(): Promise<{ hops: CanaryReading[] }> }> {
    const home = mkdtempSync(join(tmpdir(), "headroom-canary-"));
    const env = { ...process.env, HEADROOM_HOME: home };
    const daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "1", "--canary", canary] });
    stops.push(async () => {
      await daemon.stop();
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    });
    const connection = connectTo(daemon.discovery);
    return { read: () => connection.call<{ hops: CanaryReading[] }>(["resources", "canary"], {}) };
  }

  it("calls its own face, and gives the round over HTTP", async () => {
    const { read } = await daemonOf("1s");
    await expect.poll(async () => (await read()).hops[0]?.steps, { timeout: 30_000, interval: 250 }).toMatchObject({ claim: expect.any(Number), release: expect.any(Number) });
    const [reading] = (await read()).hops;
    expect(reading).toMatchObject({ hop: "local", heldMb: 0, problem: null, unheld: [] });
  }, 90_000);

  it("makes no round with --canary off", async () => {
    const { read } = await daemonOf("off");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect((await read()).hops).toEqual([]);
  }, 60_000);
});
