/**
 * The read-only daemon: `headroom serve --read-only`. It is for a computer whose jobs headroom does not control, for example
 * a hypervisor node. It gives readings, and it grants, stops and changes nothing.
 *
 * Three guards hold this rule:
 *
 * - The engine has the option `readOnly`. Each method that changes something throws, and the engine cannot reach its stop.
 * - The host has only the procedures of `readOnlyProcedures`. None of them writes.
 * - This file starts no child process. It has no gateway, no hook, no dashboard, no worktree cleanup and no restart.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { createSampler, Engine, type EngineOptions } from "@headroom/core";
import type { AnyProcedure } from "@procedures/client";
import { peerHostOptions } from "@procedures/peer";
import { runProcedureHost } from "@procedures/server";
import { answers } from "./client.ts";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry, SLEEP_GAP_MS, type ServeOptions } from "./daemon.ts";
import { openEarlyListener } from "./early-listener.ts";
import { loadBook, NodeWatch } from "./node-watch.ts";
import { announceDaemon, bookPath, databasePath, headroomHome, otelEnvPath, readDiscovery, removeDiscovery, tailnetSettingsPath } from "./paths.ts";
import { readingMetrics, readingsOf, readingsProcedure, type Readings } from "./readings.ts";
import { DAEMON_TITLE } from "./service.ts";
import { TracedStore } from "./spans.ts";
import { readTailnetSettings, tailnetListener, withTailnet } from "./tailnet.ts";
import { daemonVersion, exportProcessors, startTelemetry, withTraceIds } from "./telemetry.ts";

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

/** This function gives the procedures of the read-only daemon. Each of them only reads. */
export function readOnlyProcedures(read: () => Readings): AnyProcedure[] {
  return [readingsProcedure(read)];
}

/** This function runs the read-only daemon until a signal stops it. It gives the exit code. */
export async function serveReadOnly(options: ReadOnlyOptions): Promise<number> {
  const log = withTraceIds(options.log);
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
  const engine = readOnlyEngine({ sampler, store: new TracedStore(databasePath()), sleepGapMs: SLEEP_GAP_MS });
  const book = loadBook(bookPath());
  if (book instanceof Error) log(`headroom cannot compare the node with its book: ${book.message}.`);
  const watch = new NodeWatch({ book, log });
  const read = (): Readings => readingsOf(engine.status(), computer, watch.readings());

  const token = randomBytes(32).toString("hex");
  const base = peerHostOptions(
    { id: `headroom-${process.pid}`, transports: [{ type: "http", port, host, basePath: "/api" }], registry: daemonRegistry(readOnlyProcedures(read)), policy: daemonPolicy(token) },
    "headroom",
  );
  const spanExport = await exportProcessors(otelEnvPath());
  if (spanExport.problem !== undefined) log(`headroom does not export its readings: the settings file ${otelEnvPath()} is bad: ${spanExport.problem}`);
  if (spanExport.endpoint !== undefined) log(`headroom exports its spans${spanExport.meterProvider === undefined ? "" : " and metrics"} to ${spanExport.endpoint}`);
  const tailnet = readTailnetSettings(tailnetSettingsPath(), log);
  const tailnetPart = tailnet === null ? null : tailnetListener(tailnet, log);

  let stopWork = (): void => undefined;
  const started = await runProcedureHost({
    name: "headroom",
    mode: options.mode ?? "foreground",
    declare: (svc, procedureHost) => {
      svc.onPhase("tear down dependencies", () => stopWork());
      tailnetPart?.declare(svc, procedureHost);
    },
    host: tailnet === null ? base : withTailnet(base, tailnet, token),
    log,
    telemetry: () =>
      startTelemetry({
        version: daemonVersion(),
        hostName: computer,
        spanProcessors: spanExport.spanProcessors,
        ...(spanExport.meterProvider === undefined ? {} : { meterProvider: spanExport.meterProvider }),
      }),
  });
  if (started.life.state !== "running") {
    log("headroom did not start:");
    for (const error of started.life.errors) log(`  ${String(error)}`);
    engine.close();
    await started.life.done;
    return 1;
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
    try {
      engine.tick();
    } catch (error) {
      log(`The tick failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (Date.now() - checkedAt >= NODE_CHECK_MS) void check();
  };
  // The first reads come before the metrics and the discovery file, so the first answer has real values.
  engine.tick();
  await check();
  const readingsMetrics = readingMetrics(read);
  const stopNodeMetrics = watch.metrics();
  announceDaemon({ pid: process.pid, endpoint: `http://${host}:${port}/api`, token, startedAt: new Date().toISOString() }, null);
  log(`headroom only reads on this computer, at http://${host}:${port}/api (process ${process.pid})`);
  const timer = setInterval(tick, options.tickMs ?? 2000);

  let stopped = false;
  stopWork = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    stopNodeMetrics();
    readingsMetrics.stop();
    engine.close();
    removeDiscovery();
  };
  await started.life.done;
  stopWork();
  return started.life.errors.length > 0 ? 1 : 0;
}
