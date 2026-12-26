/**
 * The read-only daemon: `headroom serve --read-only`. It is for a computer whose jobs headroom does not control, for example
 * a hypervisor node. It gives readings, and it grants, stops and changes nothing.
 *
 * With the file `rooms.json`, it also grants the rooms of the boxes of the node (H334, `node-rooms.ts`). It keeps the book of
 * the memory and answers the reports of the boxes. It still starts, stops and changes no guest and no process.
 *
 * Three guards hold this rule:
 *
 * - The engine has the option `readOnly`. Each method that changes something throws, and the engine cannot reach its stop.
 *   With rooms, only the four methods of the shares work.
 * - The host has only the procedures of `readOnlyProcedures`. With no rooms, none of them writes.
 * - This file starts no child process. It has no gateway, no hook, no dashboard, no worktree cleanup and no restart.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { createSampler, Engine, startLoop, type EngineOptions } from "@headroom/core";
import type { AnyProcedure } from "@procedures/client";
import { peerHostOptions } from "@procedures/peer";
import { runProcedureHost } from "@procedures/server";
import { withTraceWords } from "@mark1russell7/otel-ts/trace-words";
import { answers } from "./client.ts";
import { codeMetrics, codeStartLines, CodeWatch } from "./code-watch.ts";
import { compileCacheLines } from "./compile-cache.ts";
import { openEarlyListener } from "./early-listener.ts";
import { loadBook, NodeWatch } from "./node-watch.ts";
import { boxTokens, expectBoxes, loadRooms } from "./node-rooms.ts";
import { announceDaemon, removeDiscovery } from "./discovery.ts";
import { bookPath, databasePath, headroomHome, otelEnvPath, readDiscovery, roomsPath, tailnetSettingsPath } from "./paths.ts";
import { readingMetrics, readingsOf, readingsProcedure, type Readings } from "./readings.ts";
import { boxProcedures, roomMetrics } from "./rooms.ts";
import { selfMemoryMetrics } from "./self-memory.ts";
import { daemonPolicy, daemonRegistry, DEFAULT_PORT, SLEEP_GAP_MS, type ServeOptions } from "./serve-parts.ts";
import { DAEMON_TITLE, serviceCommand } from "./service.ts";
import { TracedStore } from "./spans.ts";
import { readTailnetSettings, tailnetListener, withTailnet } from "./tailnet.ts";
import { daemonVersion, exportedSignals, exportProcessors, startTelemetry, withDiagnostics } from "./telemetry.ts";

/** The time between two reads of the guests. The engine reads the processes in the same time. */
export const NODE_CHECK_MS = 10_000;

/** The options of `serveReadOnly()`: the options of `serve()` with no reserve, because this daemon grants nothing. */
export interface ReadOnlyOptions extends Omit<ServeOptions, "reserveMb" | "log"> {
  readonly log: (line: string) => void;
}

/** This function gives the engine of the read-only daemon. It looks for no large files, because it makes no disk report. */
export function readOnlyEngine(options: Omit<EngineOptions, "readOnly" | "largeFiles">): Engine {
  return new Engine({ ...options, readOnly: true, largeFiles: () => [] });
}

/**
 * This function gives the procedures of the read-only daemon. Each of them only reads. With `boxes`, the engine that keeps
 * the shares, it also gives the calls of a parent.
 */
export function readOnlyProcedures(read: () => Readings, boxes: Parameters<typeof boxProcedures>[0] | null = null): AnyProcedure[] {
  return [readingsProcedure(read), ...(boxes === null ? [] : boxProcedures(boxes))];
}

/** This function runs the read-only daemon until a signal stops it. It gives the exit code. */
export async function serveReadOnly(options: ReadOnlyOptions): Promise<number> {
  const print = withTraceWords(options.log);
  // Each line is also a log record, as in the full daemon. The export of `otel.env` sends the records to the sink.
  const log = withDiagnostics(print);
  mkdirSync(headroomHome(), { recursive: true });
  const running = readDiscovery();
  if (running && running.pid !== process.pid && (await answers(running))) {
    log(`headroom already runs as process ${running.pid} at ${running.endpoint}`);
    return options.mode === "background" ? 0 : 1;
  }
  process.title = DAEMON_TITLE;
  const host = "127.0.0.1";
  const computer = hostname();
  let port = options.port ?? DEFAULT_PORT;
  if (port === 0) {
    // The early listener finds a free port, as in the full daemon.
    const early = await openEarlyListener({ port, host });
    if (early instanceof Error) {
      log(`headroom did not start: no free port: ${early.message}`);
      return 1;
    }
    port = early.port;
    await early.close();
  }

  const sampler = await createSampler();
  const tailnet = readTailnetSettings(tailnetSettingsPath(), log);
  // H334: the rooms of the boxes. A bad file grants nothing, and each box then keeps its last room.
  const loaded = loadRooms(roomsPath(), { otherTokens: tailnet === null ? [] : [tailnet.token] });
  if (loaded instanceof Error) log(`headroom grants no rooms: ${loaded.message}.`);
  const rooms = loaded instanceof Error ? null : loaded;
  const engine = readOnlyEngine({ sampler, store: new TracedStore(databasePath()), sleepGapMs: SLEEP_GAP_MS, ...(rooms === null ? {} : { grantsRooms: true, reserveMb: rooms.reserveMb }) });
  const book = loadBook(bookPath());
  if (book instanceof Error) log(`headroom cannot compare the node with its book: ${book.message}.`);
  const watch = new NodeWatch({ book, log, print });
  const read = (): Readings => readingsOf(engine.status(), computer, watch.readings());

  const token = randomBytes(32).toString("hex");
  // H344: the commit that runs, and the installed commit.
  const code = new CodeWatch({ cli: serviceCommand().cli });
  const base = peerHostOptions(
    { id: `headroom-${process.pid}`, transports: [{ type: "http", port, host, basePath: "/api" }], registry: daemonRegistry(readOnlyProcedures(read, rooms === null ? null : engine)), policy: daemonPolicy(token) },
    "headroom",
  );
  const spanExport = await exportProcessors(otelEnvPath());
  if (spanExport.problem !== undefined) log(`headroom does not export its readings: the settings file ${otelEnvPath()} is bad: ${spanExport.problem}`);
  if (spanExport.endpoint !== undefined) log(`headroom exports its ${exportedSignals(spanExport)} to ${spanExport.endpoint}`);
  const tailnetPart = tailnet === null ? null : tailnetListener(tailnet, log);

  let stopWork = async (): Promise<void> => undefined;
  const started = await runProcedureHost({
    name: "headroom",
    mode: options.mode ?? "foreground",
    declare: (svc, procedureHost) => {
      svc.onPhase("tear down dependencies", () => stopWork());
      tailnetPart?.declare(svc, procedureHost);
    },
    host: tailnet === null ? base : withTailnet(base, tailnet, token, rooms === null ? [] : boxTokens(rooms)),
    log,
    telemetry: () =>
      startTelemetry({
        version: daemonVersion(),
        hostName: computer,
        commit: code.status().running,
        spanProcessors: spanExport.spanProcessors,
        ...(spanExport.meterProvider === undefined ? {} : { meterProvider: spanExport.meterProvider }),
        ...(spanExport.loggerProvider === undefined ? {} : { loggerProvider: spanExport.loggerProvider }),
      }),
  });
  if (started.life.state !== "running") {
    log("headroom did not start:");
    for (const error of started.life.errors) log(`  ${String(error)}`);
    engine.close();
    await started.life.done;
    return 1;
  }

  if (rooms !== null) {
    expectBoxes(engine, rooms, log);
    log(`headroom grants the rooms of ${rooms.boxes.length} boxes${tailnet === null ? ". It has no face on the tailnet, so no box can report" : ""}.`);
  }

  let checkedAt = 0;
  let checking = false;
  /** The read of the guests has a deadline, and the tick does not wait for it. At most one check is open. */
  const check = async (): Promise<void> => {
    if (checking) return;
    checking = true;
    try {
      const now = Date.now();
      checkedAt = now;
      await watch.check(engine.status().memory.totalMb, now);
    } catch (error) {
      log(`The check of the node failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      checking = false;
    }
  };
  const tick = (): void => {
    // A failed tick does not stop the check of the node.
    if (Date.now() - checkedAt >= NODE_CHECK_MS) void check();
    engine.tick();
  };
  // The first reads come before the metrics and the discovery file, so the first answer has real values.
  engine.tick();
  await check();
  const readingsMetrics = readingMetrics(read);
  const stopCodeMetrics = codeMetrics(() => code.status());
  // H341: the parts of the memory of this daemon, as in the full daemon.
  const stopSelfMemoryMetrics = selfMemoryMetrics();
  const stopNodeMetrics = watch.metrics();
  const roomGauges = rooms === null ? null : roomMetrics(engine);
  await announceDaemon({ pid: process.pid, endpoint: `http://${host}:${port}/api`, token, startedAt: new Date().toISOString() }, null);
  log(`headroom only reads on this computer${rooms === null ? "" : " and grants the rooms of its boxes"}, at http://${host}:${port}/api (process ${process.pid})`);
  for (const line of [...codeStartLines(code.status()), ...compileCacheLines()]) log(line);
  const ticks = startLoop({ name: "tick", everyMs: options.tickMs ?? 2000, onError: (error) => log(`The tick failed: ${error instanceof Error ? error.message : String(error)}`) }, tick);

  let stopped = false;
  stopWork = async () => {
    if (stopped) return;
    stopped = true;
    ticks.stop();
    stopNodeMetrics();
    roomGauges?.stop();
    readingsMetrics.stop();
    stopCodeMetrics();
    stopSelfMemoryMetrics();
    engine.close();
    await removeDiscovery();
  };
  await started.life.done;
  await stopWork();
  return started.life.errors.length > 0 ? 1 : 0;
}
