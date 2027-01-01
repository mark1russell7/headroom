import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { BAD_SETTINGS, Engine, Store, type Alert, type RoomReport, type Sampler } from "@headroom/core";
import { errorKind } from "@mark1russell7/otel-ts/error-kind";
import { seedOf } from "@mark1russell7/rigor-generators";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { NoAnswer } from "./call-limit.ts";
import { BOX_HEADER } from "./caller.ts";
import type { Connection } from "./client.ts";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry } from "./serve-parts.ts";
import { boxTokens, expectBoxes, loadRooms, parseRooms, ROOMS_FORMAT, type NodeRooms } from "./node-rooms.ts";
import { readOnlyEngine, readOnlyProcedures } from "./read-only.ts";
import type { Readings } from "./readings.ts";
import { LINK_BACK_EVENT, LINK_LOST_EVENT, LINK_ROUND_SPAN, LINK_ROUNDS_METRIC, LINK_SILENCE_METRIC, LINK_SILENT_MS, loadParent, parentConnection, parseParent, RoomLink, roomLinkProcedure } from "./room-link.ts";
import { reportRoom, ROOM_REPORT_SPAN } from "./rooms.ts";
import { TAILNET_FACE, tailnetFace } from "./tailnet.ts";
import { startTelemetry } from "./telemetry.ts";

// A host that grants rooms and its boxes, with the link between them: over HTTP, and over a connection that loses messages.

const LOCAL_TOKEN = "local-token-of-the-host-for-the-link-test";
const TAILNET_TOKEN = "tailnet-token-of-the-link-test-0123456789";
const TOKEN_A = "token-of-box-a-of-the-link-test-0123456789";
const TOKEN_B = "token-of-box-b-of-the-link-test-0123456789";
const ROOMS: NodeRooms = {
  reserveMb: 4000,
  boxes: [
    { box: "a", memoryMb: 12_000, token: TOKEN_A },
    { box: "b", memoryMb: 10_000, token: TOKEN_B },
  ],
};

const sampler = (totalMb: number): Sampler => ({
  memory: () => ({ totalMb, availableMb: totalMb, commitMb: 0, commitLimitMb: totalMb * 2, kernelPagedMb: 0, kernelNonpagedMb: 0 }),
  processes: () => [],
  close: () => undefined,
});

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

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

/** A node with 32 GB that grants the rooms of `rooms`. */
function hostEngine(rooms: NodeRooms = ROOMS): Engine {
  const engine = readOnlyEngine({ sampler: sampler(32_000), store: new Store(":memory:"), sessionsDir: "/nowhere", grantsRooms: true, reserveMb: rooms.reserveMb });
  stops.push(() => engine.close());
  expectBoxes(engine, rooms, () => undefined);
  return engine;
}

function boxEngine(totalMb: number): Engine {
  const engine = new Engine({ sampler: sampler(totalMb), store: new Store(":memory:"), sessionsDir: "/nowhere", reserveMb: 0 });
  stops.push(() => engine.close());
  engine.tick();
  return engine;
}

/** This function serves a host as the read-only daemon does, and gives the URL of the face of the tailnet. */
async function serveHost(engine: Engine): Promise<string> {
  const read = (): Readings => ({ format: "headroom-readings/1" }) as Readings;
  const base = peerHostOptions({ id: "headroom-test", transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }], registry: daemonRegistry(readOnlyProcedures(read, engine)), policy: daemonPolicy(LOCAL_TOKEN) }, "headroom");
  const host = createProcedureHost({ ...base, listen: undefined, faces: { ...base.faces, [TAILNET_FACE]: tailnetFace({ token: TAILNET_TOKEN, localToken: LOCAL_TOKEN, boxes: boxTokens(ROOMS) }) } });
  const server = createServer((req, res) => {
    if (!host.handler(req, res)) res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/tailnet`;
}

const at = (endpoint: string, token: string): Connection => parentConnection({ parent: "node", box: "-", endpoint, token });

function linkOf(engine: Engine, box: string, connection: Pick<Connection, "call">, more: Partial<ConstructorParameters<typeof RoomLink>[0]> = {}): RoomLink {
  const link = new RoomLink({ engine, settings: { parent: "node", box }, connection, log: () => undefined, ...more });
  stops.push(() => link.stop());
  engine.attachRoom("node", box);
  return link;
}

/** A connection straight to the shares of a host. `fate` can lose the report or the answer. */
function direct(host: Engine, fate: () => "ok" | "lost" | "answer-lost" = () => "ok"): Pick<Connection, "call"> {
  return {
    call: async <T>(_path: readonly string[], input: unknown): Promise<T> => {
      const now = fate();
      if (now === "lost") throw new NoAnswer("lost");
      const answer = reportRoom(host, input as RoomReport);
      if (now === "answer-lost") throw new NoAnswer("lost");
      return answer as T;
    },
  };
}

describe("the link of a box to its parent over HTTP", () => {
  it("carries the attach, a shrink with a lease and a move between two boxes, in one trace for each round", async () => {
    const capture = capturedContext();
    const host = hostEngine();
    const endpoint = await serveHost(host);
    const [a, b] = [boxEngine(12_000), boxEngine(10_000)];
    const [linkA, linkB] = [linkOf(a, "a", at(endpoint, TOKEN_A)), linkOf(b, "b", at(endpoint, TOKEN_B))];
    // Before the first order, the box has no room for a new job.
    expect(a.request({ holder: "h", job: "early", amounts: { memory: 100 } }).state).toBe("waiting");
    expect(await linkA.round()).toMatchObject({ parent: "node", box: "a", outcome: "settled", problem: null });
    expect(await linkB.round()).toMatchObject({ outcome: "settled" });
    expect(a.room()).toMatchObject({ targetMb: 12_000, limitMb: 12_000 });
    expect(host.rooms()).toMatchObject({ memoryMb: 28_000, countedMb: 22_000, freeMb: 6000 });
    // The host gets no call of its own: it answers the box, and the report of the host has the trace of the box.
    const spans = await capture.spans();
    const round = spans.find((span) => span.name === LINK_ROUND_SPAN);
    const report = spans.find((span) => span.name === ROOM_REPORT_SPAN);
    expect(report?.spanContext().traceId).toBe(round?.spanContext().traceId);

    a.tick();
    const lease = a.request({ holder: "h", job: "large", amounts: { memory: 9000 } });
    expect(lease.state).toBe("granted");
    expect(host.moveRoom("a", "b", 1)).toMatchObject({ ok: false });
    expect(host.setBox({ do: "limit", box: "a", mb: 5000 })).toEqual({ ok: true });
    expect(await linkA.round()).toMatchObject({ outcome: "shrinking" });
    // The lease of the box holds more than the new limit, so the host does not give that memory away.
    const held = host.rooms().boxes.find((each) => each.box === "a")?.countedMb ?? 0;
    expect(held).toBeGreaterThanOrEqual(9000);
    a.release(lease.id, "the job ended");
    expect(await linkA.round()).toMatchObject({ outcome: "settled" });
    expect(host.rooms().boxes.find((each) => each.box === "a")).toMatchObject({ targetMb: 5000, countedMb: 5000 });
  });

  it("lets a box report only for itself, and gives a box nothing else", async () => {
    const host = hostEngine();
    const endpoint = await serveHost(host);
    const a = at(endpoint, TOKEN_A);
    const report: RoomReport = { box: "b", attach: "x", kind: "attach", number: null, limitMb: 0, heldMb: 0 };
    await expect(a.call(["resources", "boxReport"], report)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(host.rooms().boxes.map((each) => each.attach)).toEqual([null, null]);
    for (const path of [["readings", "status"], ["resources", "boxes"], ["resources", "boxSet"], ["procedure", "manifest"]]) await expect(a.call(path, {}), path.join(".")).rejects.toThrow();
    // The token of the tailnet reads, and it reports for no box.
    await expect(at(endpoint, TAILNET_TOKEN).call(["resources", "boxReport"], report)).rejects.toThrow();
    // A caller that writes the header of the face itself is still the box of its token.
    const forged = await fetch(`${endpoint}/resources/boxReport`, { method: "POST", headers: { authorization: `Bearer ${TOKEN_A}`, "content-type": "application/json", [BOX_HEADER]: "b" }, body: JSON.stringify(report) });
    expect(forged.status).toBe(403);
    await expect(at(endpoint, "wrong-token-of-the-link-test-0123456789").call(["resources", "boxReport"], report)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await a.call(["resources", "boxReport"], { ...report, box: "a" })).toMatchObject({ verdict: "attached" });
  });

  it("refuses two boxes with one token, and a box with the token of the daemon", () => {
    const face = (boxes: { box: string; token: string }[]) => () => tailnetFace({ token: TAILNET_TOKEN, localToken: LOCAL_TOKEN, boxes });
    expect(face([{ box: "a", token: TOKEN_A }, { box: "b", token: TOKEN_A }])).toThrow(/same as another/);
    expect(face([{ box: "a", token: LOCAL_TOKEN }])).toThrow(/same as another/);
    expect(face([{ box: "a", token: TAILNET_TOKEN }])).toThrow(/same as another/);
  });
});

describe("a parent that gives no answer", () => {
  it("leaves the room as it is, gives one record and an alert after the set time, and ends the alert at the next answer", async () => {
    const capture = capturedContext();
    const host = hostEngine();
    const box = boxEngine(12_000);
    let now = 1_000_000;
    let fate: "ok" | "lost" = "ok";
    const lines: string[] = [];
    const notes = new Map<string, Omit<Alert, "since">>();
    const engine = { attachRoom: box.attachRoom.bind(box), room: box.room.bind(box), roomReport: box.roomReport.bind(box), applyRoom: box.applyRoom.bind(box), note: (alert: Omit<Alert, "since">) => void notes.set(alert.id, alert), endNote: (id: string) => void notes.delete(id) };
    const link = linkOf(box, "a", direct(host, () => fate), { engine, now: () => now, log: (line) => lines.push(line) });
    await link.round();
    const room = box.room();
    fate = "lost";
    // The host takes the room away at this time, and the box does not hear it. The box keeps its room, and the host counts it.
    host.setBox({ do: "limit", box: "a", mb: 1000 });
    now += 10_000;
    expect(await link.round()).toMatchObject({ outcome: "silent", heardAt: 1_000_000 });
    expect(notes.size).toBe(0);
    now += LINK_SILENT_MS;
    await link.round();
    expect([...notes.values()]).toMatchObject([{ kind: "room", subject: "node" }]);
    expect(box.room()).toEqual(room);
    expect(host.rooms().countedMb).toBe(22_000);
    fate = "ok";
    expect(await link.round()).toMatchObject({ outcome: "settled" });
    expect(notes.size).toBe(0);
    expect(box.room()).toMatchObject({ targetMb: 1000 });
    expect(lines).toHaveLength(2);
    const rounds = (await capture.spans()).filter((span) => span.name === LINK_ROUND_SPAN);
    expect(rounds.map((span) => span.attributes["error.type"])).toEqual([undefined, "timeout", "timeout", undefined]);
    expect((await capture.logRecords()).map((log) => log.eventName).filter((name) => name?.startsWith("headroom.room.link"))).toEqual([LINK_LOST_EVENT, LINK_BACK_EVENT]);
    const points = await capture.metricPoints();
    expect(points.filter((point) => point.name === LINK_ROUNDS_METRIC).map((point) => point.attributes["headroom.room.link.outcome"]).sort()).toEqual(["settled", "silent"]);
    expect(points.some((point) => point.name === LINK_SILENCE_METRIC)).toBe(true);
  });

  it("gives an alert at once when the parent has no share for the box, and when the broker has another parent", async () => {
    const host = hostEngine();
    const box = boxEngine(12_000);
    const link = linkOf(box, "c", direct(host));
    expect(await link.round()).toMatchObject({ outcome: "refused", problem: "the parent has no share for this box" });
    expect(box.alerts().active.some((alert) => alert.kind === "room")).toBe(true);
    const other = new RoomLink({ engine: box, settings: { parent: "second", box: "c" }, connection: direct(host), log: () => undefined });
    expect(other.start()).toBe(false);
    other.stop();
    expect(box.room()).toMatchObject({ parent: "node", box: "c" });
    box.attachRoom("node", "c");
    box.detachRoom();
    expect(await link.round()).toMatchObject({ outcome: "refused", problem: "a person detached this broker from its parent" });
    // The room of another parent is not the state of this link, so no report of it goes to this parent.
    box.attachRoom("second", "c");
    expect(await link.round()).toMatchObject({ outcome: "refused", answerMs: null, problem: "a person attached this broker to another parent" });
  });

  it("does not wait longer than its limit for a parent that hangs", async () => {
    const box = boxEngine(12_000);
    const link = linkOf(box, "a", { call: () => new Promise(() => undefined) }, { callMs: 20 });
    expect(await link.round()).toMatchObject({ outcome: "silent", answerMs: null });
    const [procedure] = [roomLinkProcedure(() => link.reading())];
    expect(await (procedure.handler as unknown as () => Promise<unknown>)()).toMatchObject({ link: { outcome: "silent" } });
  });

  it("keeps the sum of the rooms in the memory of the host, with lost reports and lost answers (seeded property)", async () => {
    const step = fc.oneof(
      fc.record({ do: fc.constant("round" as const), box: fc.constantFrom(0, 1), fates: fc.array(fc.constantFrom("ok" as const, "lost" as const, "answer-lost" as const), { minLength: 4, maxLength: 4 }) }),
      fc.record({ do: fc.constant("limit" as const), box: fc.constantFrom(0, 1), mb: fc.integer({ min: 0, max: 20_000 }) }),
      fc.record({ do: fc.constant("move" as const), box: fc.constantFrom(0, 1), mb: fc.integer({ min: 1, max: 6000 }) }),
      fc.record({ do: fc.constant("job" as const), box: fc.constantFrom(0, 1), mb: fc.integer({ min: 1, max: 9000 }) }),
      fc.record({ do: fc.constant("end" as const), box: fc.constantFrom(0, 1) }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 30 }), async (steps) => {
        const names = ["a", "b"] as const;
        const host = hostEngine({ reserveMb: 4000, boxes: [{ box: "a", memoryMb: 14_000, token: null }, { box: "b", memoryMb: 14_000, token: null }] });
        const boxes = [boxEngine(20_000), boxEngine(20_000)] as const;
        let fates: ("ok" | "lost" | "answer-lost")[] = [];
        const links = boxes.map((box, index) => linkOf(box, names[index] as string, direct(host, () => fates.shift() ?? "ok")));
        const jobs: string[][] = [[], []];
        const check = (): void => {
          const view = host.rooms();
          expect(view.countedMb).toBeLessThanOrEqual(view.memoryMb);
          // Each limit that a box believes is a part of the count of the host.
          boxes.forEach((box, index) => expect(box.room()?.limitMb ?? 0).toBeLessThanOrEqual(view.boxes[index]?.countedMb ?? 0));
        };
        for (const each of steps) {
          const box = boxes[each.box] as Engine;
          if (each.do === "round") {
            fates = [...each.fates];
            await links[each.box]?.round();
          } else if (each.do === "limit") host.setBox({ do: "limit", box: names[each.box] as string, mb: Math.min(each.mb, 14_000) });
          else if (each.do === "move") host.moveRoom(names[each.box] as string, names[1 - each.box] as string, each.mb);
          else if (each.do === "job") jobs[each.box]?.push(box.request({ holder: "h", job: "j", amounts: { memory: each.mb } }).id);
          else {
            const id = jobs[each.box]?.shift();
            if (id !== undefined) box.release(id, "ended");
          }
          check();
        }
        // With no more loss, each box gets the last order of the host.
        fates = [];
        for (let round = 0; round < 4; round++) for (const link of links) await link.round();
        check();
        boxes.forEach((box, index) => expect(box.room()?.targetMb).toBe(host.rooms().boxes[index]?.targetMb));
        for (const stop of stops.splice(0).reverse()) await stop();
      }),
      { seed: seedOf("headroom room link"), numRuns: 40 },
    );
  });
});

describe("the settings of the link and of the rooms", () => {
  const files = (path: string): string => {
    const texts: Record<string, string> = { "/a": `${TOKEN_A}\n`, "/b": TOKEN_B, "/short": "short", "/tailnet": TAILNET_TOKEN };
    if (path === "/busy") throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
    const text = texts[path];
    if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return text;
  };

  it("reads the parent, and sends the token only to an address of the tailnet", () => {
    const parent = { parent: "node", box: "a", endpoint: "http://100.64.0.7:4732/tailnet", tokenFile: "/a" };
    expect(parseParent(JSON.stringify(parent), files)).toEqual({ parent: "node", box: "a", endpoint: parent.endpoint, token: TOKEN_A });
    expect(parseParent(JSON.stringify({ ...parent, endpoint: "http://[fd7a:115c:a1e0::7]:4732/tailnet" }), files).box).toBe("a");
    for (const endpoint of ["http://192.168.1.4:4732/tailnet", "http://example.com/tailnet", "http://127.0.0.1:1/tailnet", "http://u:p@100.64.0.7/tailnet", "ftp://100.64.0.7", "100.64.0.7"]) {
      expect(() => parseParent(JSON.stringify({ ...parent, endpoint }), files), endpoint).toThrow(/address of a tailnet/);
    }
    expect(() => parseParent(JSON.stringify({ ...parent, tokenFile: "/short" }), files)).toThrow(/fewer than/);
    expect(() => parseParent(JSON.stringify({ ...parent, tokenFile: "/none" }), files)).toThrow(/cannot be read/);
    expect(() => parseParent(JSON.stringify({ ...parent, extra: 1 }), files)).toThrow();
    expect(loadParent("/none", files)).toBeNull();
    expect(errorKind(loadParent("/a", files))).toEqual(BAD_SETTINGS);
    expect(errorKind(loadParent("/busy", files))).toEqual({ kind: "exhausted", action: "report" });
  });

  it("reads the rooms, and refuses a token that two callers have", () => {
    const rooms = { format: ROOMS_FORMAT, reserveMb: 4000, boxes: [{ box: "a", memoryMb: 100, tokenFile: "/a" }, { box: "pool", memoryMb: 200 }] };
    expect(parseRooms(JSON.stringify(rooms), { readText: files })).toEqual({ reserveMb: 4000, boxes: [{ box: "a", memoryMb: 100, token: TOKEN_A }, { box: "pool", memoryMb: 200, token: null }] });
    const second = (box: object) => () => parseRooms(JSON.stringify({ ...rooms, boxes: [rooms.boxes[0], box] }), { readText: files, otherTokens: [TAILNET_TOKEN] });
    expect(second({ box: "b", memoryMb: 1, tokenFile: "/a" })).toThrow(/also the token/);
    expect(second({ box: "b", memoryMb: 1, tokenFile: "/tailnet" })).toThrow(/also the token/);
    expect(second({ box: "b", memoryMb: 1, tokenFile: "/short" })).toThrow(/fewer than/);
    expect(second({ box: "a", memoryMb: 1 })).toThrow(/same name/);
    // A read with too many open files is not a fault of the settings, also for the token file of one box.
    const taken = JSON.stringify({ ...rooms, boxes: [{ box: "a", memoryMb: 100, tokenFile: "/busy" }] });
    expect(errorKind(loadRooms("/rooms", { readText: (path) => (path === "/rooms" ? taken : files(path)) }))).toEqual({ kind: "exhausted", action: "report" });
    expect(loadRooms("/none", { readText: files })).toBeNull();
    expect(errorKind(loadRooms("/a", { readText: files }))).toEqual(BAD_SETTINGS);
    expect(errorKind(loadRooms("/busy", { readText: files }))).toEqual({ kind: "exhausted", action: "report" });
  });

  it("names a box that does not fit, and a box of the store that the file does not have", () => {
    const host = hostEngine();
    const lines: string[] = [];
    expectBoxes(host, { reserveMb: 4000, boxes: [{ box: "a", memoryMb: 12_000, token: null }, { box: "c", memoryMb: 20_000, token: null }] }, (line) => lines.push(line));
    expect(lines).toEqual([expect.stringMatching(/no new size to the box c: the host has 6000 MB free/), expect.stringMatching(/box b is not in the rooms file/)]);
  });

  it("gives a box a size above its memory with mostMb, also at each later start, and serves the trace", () => {
    const parsed = parseRooms(JSON.stringify({ format: ROOMS_FORMAT, reserveMb: 1000, boxes: [{ box: "a", memoryMb: 2000, mostMb: 5000 }] }));
    expect(parsed.boxes).toEqual([{ box: "a", memoryMb: 2000, mostMb: 5000, token: null }]);
    expect(() => parseRooms(JSON.stringify({ format: ROOMS_FORMAT, reserveMb: 1000, boxes: [{ box: "a", memoryMb: 2000, mostMb: 1000 }] }))).toThrow(/mostMb below its memoryMb/);
    const host = hostEngine();
    const lines: string[] = [];
    const sizeOf = () => host.rooms().boxes.find((each) => each.box === "d");
    const rooms: NodeRooms = { reserveMb: 4000, boxes: [{ box: "d", memoryMb: 1000, mostMb: 5000, token: null }] };
    for (let start = 0; start < 2; start += 1) {
      expectBoxes(host, rooms, (line) => lines.push(line));
      expect(sizeOf()).toMatchObject({ sizeMb: 5000, targetMb: 1000, countedMb: 1000 });
    }
    expect(lines.filter((line) => line.includes("no new size"))).toEqual([]);
    const paths = readOnlyProcedures(() => ({}) as Readings, host).map((each) => each.path.join("."));
    expect(paths).toEqual(expect.arrayContaining(["resources.roomTrace", "resources.boxPolicy"]));
  });
});
