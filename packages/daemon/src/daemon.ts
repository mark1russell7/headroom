/**
 * The daemon: one engine, served by `runProcedureHost` of the client on a local port.
 *
 * The runner of `@mark1russell7/service` owns the signals, the stop in stages and the exit.
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { hostname, uptime as systemUptime } from "node:os";
import { autoReapText, CANARY_EVERY_MS, CANARY_HOLDER, createSampler, DockerReader, Engine, JOB_MARK_ENV, OUTSIDE_MARK, OwnStartCounter, ownStartPath, platformOf, processIsAlive, readResourceSamples, removalText, safeStopListText, safeStopText, ServiceMonitor, userSeal, utcClock, waitsForRoom, WORKTREE_IDLE_MS, startLoop, type OutsideBudgetSettings } from "@headroom/core";
import { defineModule, hostPolicy, manifestProcedure, ProcedureRegistry, REGISTRY_READ_EFFECTS, registerModules, tracingInterceptor, withEffects, type AnyProcedure, type HostPolicy } from "@procedures/client";
import { peerHostOptions, type HostFaceFactory, type ProcedureHostOptions } from "@procedures/peer";
import { runProcedureHost } from "@procedures/server";
import { withConnection } from "./caller.ts";
import { Canary, canaryProcedure, type CanaryHop } from "./canary.ts";
import { answers, connectTo } from "./client.ts";
import { codeMetrics, codeStartLines, CodeWatch } from "./code-watch.ts";
import { CLIENT_TITLE, DeferredStarts, launchClient } from "./deferred.ts";
import { DeferredFiles } from "./deferred-files.ts";
import { dashboardFace } from "./dashboard.ts";
import { openEarlyListener } from "./early-listener.ts";
import { hookCheck } from "./hook-check.ts";
import { hookFace } from "./hook-face.ts";
import { hookRunTime } from "./hook-run-time.ts";
import { McpGateway } from "./gateway.ts";
import { printer } from "./print.ts";
import { toolsFace } from "./tools-face.ts";
import { CertificateReader, expiryMetrics } from "./expiry.ts";
import { dockerGet, serviceChecks } from "./health.ts";
import { DAEMON_TITLE, restartFromDaemon, serviceCommand } from "./service.ts";
import { diskReportMetrics } from "./disk-change.ts";
import { readReport, readSummary } from "./disk-report.ts";
import { DiskReportSchedule, launchReport } from "./disk-schedule.ts";
import { announceDaemon, removeDiscovery } from "./discovery.ts";
import { databasePath, deferredStartsDir, diskReportPath, headroomHome, leaseEndsDir, otelEnvPath, parentPath, readDiscovery, readPlannedStop, startLogPath, tailnetSettingsPath } from "./paths.ts";
import { readingMetrics, readingsOf, readingsProcedure } from "./readings.ts";
import { readTailnetSettings, tailnetListener, withTailnet } from "./tailnet.ts";
import { gateCheck, HOOK_MEASURE_BUDGET_MS, longPathRefusal, NativeImages } from "./native-paths.ts";
import { EndedClients } from "./job-left.ts";
import { LinkGate } from "./link-gate.ts";
import { TracedStore } from "./spans.ts";
import { engineDifferenceLine, grantMetrics, holdMetrics, kindBreakLine, kindBreakMetrics, queueEngineMetrics } from "./grant-metrics.ts";
import { conditionMetrics } from "./condition-metrics.ts";
import { trendMetrics } from "./trend-metrics.ts";
import { grantNumberMetrics, recordStoreStart } from "./grant-numbers.ts";
import { githubMetrics, githubProcedures, githubReader, ghStartsOf } from "./github-quota.ts";
import { lastStatuses, outsideMetrics, outsideProcedures, outsideReader } from "./outside-budgets.ts";
import { loadParent, parentConnection, RoomLink, roomLinkProcedure } from "./room-link.ts";
import { roomMetrics } from "./rooms.ts";
import { engineFaults, traceMetrics, unreadMetric } from "./engine-faults.ts";
import { headMetrics } from "./head-metrics.ts";
import { diskSpeedMetrics } from "./disk-speed-metrics.ts";
import { diskTrendMetrics } from "./disk-trend-metrics.ts";
import { kernelJumpMetrics } from "./kernel-jump-metrics.ts";
import { readerMetrics } from "./reader-metrics.ts";
import { innerMetrics } from "./inner-metrics.ts";
import { ioMetrics } from "./io-metrics.ts";
import { missedStartMetrics } from "./trace-metrics.ts";
import { cycleTelemetry } from "./cycle-telemetry.ts";
import { restoreLine, restoreMetrics } from "./restore-metrics.ts";
import { waitCauseMetrics } from "./wait-cause-metrics.ts";
import { reapTelemetry } from "./reap-telemetry.ts";
import { removalTelemetry } from "./removal-telemetry.ts";
import { innerStopTelemetry, innerStopText } from "./inner-stop-telemetry.ts";
import { NoRunNotices } from "./no-run-notices.ts";
import { queueMetrics } from "./queue-metrics.ts";
import { safeStopListTelemetry, safeStopTelemetry } from "./safe-stop-telemetry.ts";
import { sessionNotice } from "./session-notice.ts";
import { startCapMetrics } from "./start-cap-metrics.ts";
import { selfMemoryMetrics } from "./self-memory.ts";
import { stoppedMetrics, StoppedNotices } from "./stopped-notices.ts";
import { daemonVersion, exportedSignals, exportProcessors, startTelemetry, withDiagnostics, withTraceIds } from "./telemetry.ts";
import { diskProcedures, gatewayProcedures, nativeProcedures, resourceProcedures, serviceProcedures, startsProcedures, type RefusalLog } from "./procedures.ts";
import { READ_SOURCE_ATTRIBUTE, type ReadFailureReport } from "./read-failures.ts";
import { IdleRestart, idleRestartLine, recordIdleRestart } from "./restart.ts";
import { reportProcedures } from "./reports.ts";
import { startLagCheck } from "./start-lag-check.ts";
import { keepStartsBeforeStop } from "./starts-before-stop.ts";
import { SLOW_SAMPLE_IDS } from "./starts-cli.ts";
import { resumePlanFile, writeResumePlan } from "./resume.ts";
import { defaultRoots, readWorktreePlan, readWorktreeRecord, worktreeRulesKey } from "./worktree-cli.ts";
import { ownBudgetCheck, ownStartMetrics } from "./own-start-metrics.ts";
import { launchClean, WorktreeSchedule } from "./worktree-schedule.ts";

/** The default port of the daemon. */
export const DEFAULT_PORT = 4730;

/** A time between two ticks that counts as a sleep of the computer, also with no resume event (H30). The daemon ticks every 2 seconds. */
export const SLEEP_GAP_MS = 60_000;

/** The time between two sweeps of the temp folders of the ended leases (H19). */
const SWEEP_EVERY_MS = 10 * 60_000;

/** The time between two checks of the schedule of the worktree cleanup (H175). The first check comes after this time too. */
const WORKTREE_CHECK_MS = 5 * 60_000;

/**
 * This function gives the registry of the daemon: the procedures of the daemon and `procedure.manifest`. The manifest lists
 * each procedure that the policy of the host exposes, with its schemas and effects. A procedures server reads it, and
 * forwards each call of a daemon procedure to the daemon over HTTP (`peerModule` of `@procedures/client`). The manifest
 * only reads the registry.
 */
export function daemonRegistry(procedures: readonly AnyProcedure[]): ProcedureRegistry {
  const registry = new ProcedureRegistry();
  registerModules(registry, [
    defineModule("@headroom/daemon", [...procedures]),
    defineModule("@headroom/manifest", withEffects(REGISTRY_READ_EFFECTS, [manifestProcedure])),
  ]);
  return registry;
}

/**
 * This function gives the policy of the host of the daemon: the token, and a span for each procedure call. The span continues
 * the trace of the `traceparent` of the caller, and the handler runs in it. With no context of OpenTelemetry, the interceptor
 * makes no span of the API. The principal of each call has the ports of its connection, so a handler can prove its caller.
 */
export function daemonPolicy(token: string): HostPolicy {
  return hostPolicy({ token, principalOf: withConnection, interceptors: [tracingInterceptor({ onSpan: () => undefined })] });
}

/** This function adds faces to the options of the host, and puts each of them on each listener of the host (H194). */
export function withFaces(base: ProcedureHostOptions, faces: Readonly<Record<string, HostFaceFactory>>): ProcedureHostOptions {
  const names = Object.keys(faces);
  return {
    ...base,
    faces: { ...base.faces, ...faces },
    listen: base.listen?.map((listener) => ({ ...listener, faces: [...(listener.faces ?? []), ...names] })),
  };
}

/** The options of `serve()`. */
export interface ServeOptions {
  /**
   * The port of the daemon. The default is `DEFAULT_PORT`. The port 0 gives a free port: the early listener binds it, and
   * the procedure host and the discovery file use the same port.
   */
  readonly port?: number | undefined;
  /** The time between two ticks of the engine. The default is 2 seconds. */
  readonly tickMs?: number | undefined;
  /** The memory that the broker keeps free, in MB. The default is 1024. */
  readonly reserveMb?: number | undefined;
  /** `foreground` in a terminal: a second Ctrl-C exits at once. `background` for a service. */
  readonly mode?: "foreground" | "background" | undefined;
  readonly log?: ((line: string) => void) | undefined;
  /** The time between two rounds of the canary lease, in ms. The default is `CANARY_EVERY_MS`, and 0 turns the canary off. */
  readonly canaryMs?: number | undefined;
}

/** The pause between the answer of `service.stop` and the start of the clean stop, in milliseconds (h291). */
export const CLEAN_STOP_DELAY_MS = 200;

/**
 * The stop phase of the lifecycle that runs the stop work of the daemon (h291). It comes after the close of the
 * transports, so the clients of the hand-off do not reach this daemon.
 */
export const STOP_WORK_PHASE = "tear down dependencies";

/** This function runs the daemon until a signal stops it. It gives the exit code. */
export async function serve(options: ServeOptions = {}): Promise<number> {
  const startedAt = Date.now();
  // Each line in a span (a procedure call or a call of the hook) has the trace ids of the span. Each line is also a log
  // record with the same trace context.
  const log = withDiagnostics(withTraceIds(options.log ?? ((line: string) => printer.line(line))));
  // A daemon that a job started is not a part of that job. The processes that the daemon starts are not a part of it either.
  process.env[JOB_MARK_ENV] = OUTSIDE_MARK;
  mkdirSync(headroomHome(), { recursive: true });
  const running = readDiscovery();
  if (running && running.pid !== process.pid && (await answers(running))) {
    log(`headroom already runs as process ${running.pid} at ${running.endpoint}`);
    // This is not a failure of a service, so the service manager does not start it again.
    return options.mode === "background" ? 0 : 1;
  }
  // The daemon before this one did not remove its discovery file: another process stopped it,
  // unless `headroom service restart` marked the stop as planned. The mark stays until the new discovery file exists.
  const planned = readPlannedStop()?.pid ?? null;
  const unclean = running && running.pid !== process.pid && running.pid !== planned ? running.pid : null;
  if (planned !== null && running?.pid === planned) log(`The planned restart stopped the daemon before this one (process ${planned}).`);
  process.title = DAEMON_TITLE;
  // H344: the commit of the code that runs. The read comes early, so a pull after the start shows as a difference.
  const code = new CodeWatch({ cli: serviceCommand().cli });
  // H206: the port answers before the store, the sampler and the engine open. On 2026-11-18, the work before the bind took
  // 15 minutes after a bugcheck, and each hook call of each session got a refused connection.
  const requested = options.port ?? DEFAULT_PORT;
  const host = "127.0.0.1";
  // The name of this computer: the attribute `host.name` of the resource, and the field `host` of the readings.
  const computer = hostname();
  const early = await openEarlyListener({ port: requested, host });
  const earlyAt = process.uptime();
  // The time from the boot of the computer to the bind: a hook call before it gets a refused connection.
  const earlyAfterBoot = systemUptime();
  if (early instanceof Error) log(`The early listener did not bind ${host}:${requested}: ${early.message}. The port answers when the daemon runs.`);
  // The port 0 gives a free port. The early listener finds it, and the procedure host and the discovery file use it. Without
  // the early listener, the host gets a different free port and the discovery file names the port 0, so the daemon stops.
  if (requested === 0 && early instanceof Error) {
    log("headroom did not start: the port 0 needs the early listener to find a free port.");
    return 1;
  }
  const port = early instanceof Error ? requested : early.port;

  // The processes that the daemon starts itself. The count starts before the first part that can start one.
  const ownStarts = new OwnStartCounter();

  // In a span of the host, each write of a lease row is a child span.
  const store = new TracedStore(databasePath());
  const gateway = new McpGateway({ specs: () => store.mcpServers(), log });
  // H27: Docker, the URLs of the setting health, the MCP servers of the gateway and the hook (H194), every 30 seconds.
  // H194: the check of the hook compares the port of the hook of each install of the plugin with the port of this daemon.
  const hook = hookCheck({ port });
  const monitor = new ServiceMonitor({ checks: () => serviceChecks(store.config().health, gateway.list(), undefined, [hook]) });
  // H38: the containers of Docker every 30 seconds, and the disk use of Docker every 10 minutes. The tick starts each read.
  const docker = new DockerReader({ get: dockerGet(), log });
  // The end of the certificate of each address of the setting expiry. The tick starts each read that is due.
  const certificates = new CertificateReader({ records: () => store.config().expiry });
  // H40: the quota of the GitHub API that the sessions share. Only a lease with `github>=N` or a call starts a read.
  const github = githubReader(({ name, message, id }) => log(`headroom cannot read the GitHub quota: ${name}: ${message} (error record ${id})`));
  // H10: the npm publishes of the day and the Actions minutes of the month. A budget with no setting makes no call.
  const outsideSettings = (): OutsideBudgetSettings => store.config().outsideBudgets;
  const outside = outsideReader(outsideSettings, ({ name, message, id }) => log(`headroom cannot read a budget outside the computer: ${name}: ${message} (error record ${id})`));
  const sampler = await createSampler();
  const engine = new Engine({
    ownStarts: () => ownStarts.read(),
    sampler,
    store,
    reserveMb: options.reserveMb,
    servers: () => gateway.pids(),
    services: () => monitor.list(),
    certificates: () => certificates.last(),
    docker: () => docker.last(),
    githubQuota: () => github.read(),
    outsideBudget: (name) => outside.read(name),
    sleepGapMs: SLEEP_GAP_MS,
    // H34: at the start of a planned drain, the daemon writes the resume plan (H13) again, for the reboot.
    onDrainStart: () => {
      const plan = writeResumePlan();
      log(`The drain for the planned reboot started. The resume plan is in ${plan.path}.`);
    },
    resumePlan: () => resumePlanFile(),
    // H193: the start trace writes each start with its command line to its own file, so the rows stay after a bugcheck.
    startLogPath: startLogPath(),
    // H202: a job that ends while no daemon answers keeps its exit in an end record.
    leaseEndsDir: leaseEndsDir(),
  });
  // The end of a job whose client another process stopped goes to its holder: in the hook, in `headroom status` and in the log.
  const stoppedNotices = new StoppedNotices({ note: (alert, forMs) => engine.note(alert, forMs), endNote: (id) => engine.endNote(id), log });
  engine.onChange((changed) => stoppedNotices.changed(changed));
  if (unclean !== null) {
    const last = engine.history(Date.now() - 86_400_000).memory.at(-1)?.at;
    const after = last === undefined ? "" : `, after ${utcClock(last)}`;
    engine.note({
      id: "stop:daemon",
      kind: "stop",
      subject: "headroom daemon",
      pid: unclean,
      mb: 0,
      message: `The daemon before this one (process ${unclean}) stopped without a clean stop${after}. Another process can have stopped it.`,
    });
    log(`The daemon before this one (process ${unclean}) stopped without a clean stop.`);
  }
  // `headroom service restart --when-idle`: the daemon waits for an idle queue, and then it restarts itself. h297: at the
  // bound of the wait, it restarts also while leases wait. The clean stop of h291 keeps each waiting client.
  let stopSelf = (_reason: string): void => undefined;
  const idle: IdleRestart = new IdleRestart({
    // H31: a lease that waits for a condition does not hold the restart. The new daemon keeps it.
    waiting: () => engine.status().leases.filter(waitsForRoom).length,
    restart: (start) => {
      log(idleRestartLine(start));
      recordIdleRestart(start);
      ownStartPath("restart", () => restartFromDaemon(process.pid, log)).then(
        (stops) => {
          if (stops) stopSelf("the restart for an idle queue");
        },
        (error: unknown) => {
          log(`The restart for an idle queue did not start: ${error instanceof Error ? error.message : String(error)}`);
          idle.failed();
        },
      );
    },
  });
  // H64: a detached job that waits is a row here, with no process. The client starts at the grant.
  const service = serviceCommand();
  // A file that only this user can read keeps each start through a crash. With no protection for the file, no file is written.
  const keeper = await userSeal().then(
    (seal) => new DeferredFiles(deferredStartsDir(), seal),
    (error: unknown) => {
      log(`The starts of the detached jobs stay in memory, so a crash loses them: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    },
  );
  const deferred = new DeferredStarts({ leases: engine, launch: launchClient(service.node, service.cli, CLIENT_TITLE), keeper, onKeepError: log });
  // The end of a detached job with no run goes to its holder: in the hook, in `headroom status` and in the log.
  const noRunNotices = new NoRunNotices({ note: (alert, forMs) => engine.note(alert, forMs), endNote: (id) => engine.endNote(id), log });
  engine.onChange((changed) => noRunNotices.changed(changed));
  // H203: one cache of the native images of the folders, for the hook and for `headroom run`.
  const nativeImages = new NativeImages();
  // The gate of links between checkouts (H223) keeps its cache of links for the life of the daemon.
  const linkGate = new LinkGate();
  // H203: each refusal is a row of the store with its session, so the score of the gate tells a refusal from no command.
  // Each check adds one to the count of its session, so the score is a rate and not only a count.
  const refusalLog: RefusalLog = {
    check: (entry) => engine.recordNativeCheck(entry),
    record: (entry) => engine.recordNativeRefusal(entry),
    counts: (from, to) => engine.nativeRefusalCounts(from, to),
    checks: (from, to) => engine.nativeCheckCounts(from, to),
  };
  let canary: Canary | null = null;
  let link: RoomLink | null = null;
  const hostHops: CanaryHop[] = [];
  const registry = daemonRegistry([
    ...resourceProcedures(engine, () => idle.pending(), deferred, () => code.status()),
    ...nativeProcedures(nativeImages, refusalLog),
    ...gatewayProcedures(engine, gateway),
    // h291: `headroom service restart` and `headroom service stop` ask for this clean stop before a kill.
    ...serviceProcedures(idle, (reason) => {
      log(`A clean stop starts: ${reason}. ${deferred.size} detached jobs that wait get a client.`);
      // The stop starts after the answer, so the caller gets the answer before the listener closes.
      setTimeout(() => stopSelf(reason), CLEAN_STOP_DELAY_MS);
      return deferred.size;
    }),
    ...diskProcedures(() => readSummary(diskReportPath()), () => engine.driveSpeeds().speeds()),
    ...githubProcedures(github, (from) => ghStartsOf(startLogPath(), from)),
    ...outsideProcedures(outside, outsideSettings),
    // The readings for the other hosts: the procedure of the face of the tailnet, with the same values as the metrics.
    readingsProcedure(() => readingsOf(engine.status(), computer)),
    // H336: the last round of the canary lease. The canary starts after the start of the telemetry.
    canaryProcedure(() => canary?.readings() ?? []),
    // H333: the last round of the link to the parent of this broker.
    roomLinkProcedure(() => link?.reading() ?? null),
    // The count of the starts of a command line reads the start log in a worker thread.
    ...startsProcedures(startLogPath()),
    ...reportProcedures({ path: databasePath }),
  ]);

  const token = randomBytes(32).toString("hex");
  const base = peerHostOptions(
    { id: `headroom-${process.pid}`, transports: [{ type: "http", port, host, basePath: "/api" }], registry, policy: daemonPolicy(token) },
    "headroom",
  );
  // The export of the spans, the metrics and the log records, from `otel.env` in the folder of headroom. The early listener answers the hook
  // during the load. A bad settings file does not stop the daemon: the daemon then keeps each span in the process.
  const spanExport = await exportProcessors(otelEnvPath());
  if (spanExport.problem !== undefined) log(`headroom does not export its spans: the settings file ${otelEnvPath()} is bad: ${spanExport.problem}`);
  if (spanExport.endpoint !== undefined) {
    log(`headroom exports its ${exportedSignals(spanExport)} to ${spanExport.endpoint}`);
  }
  // The face of the tailnet: `readings.status` for the other hosts, from `tailnet.json`. With no file, the daemon serves only
  // 127.0.0.1. A settings file that cannot be read, bad settings or an address that is on no network interface of this
  // computer do not stop the daemon: the daemon logs the cause and opens no listener on the network.
  const tailnet = readTailnetSettings(tailnetSettingsPath(), log);
  const withTailnetFace = (options: ProcedureHostOptions): ProcedureHostOptions => (tailnet === null ? options : withTailnet(options, tailnet, token));
  // The listener of the face is a part of the service, but its start does not fail. A port that another process has does not
  // stop the daemon, the hook or the procedures on 127.0.0.1.
  const tailnetPart = tailnet === null ? null : tailnetListener(tailnet, log);
  // The MCP gateway, the dashboard and the hook (H194) are faces on the same listener as the procedures: /mcp/<name>, / and
  // /hooks/pre-tool-use next to /api.
  const engineAt = process.uptime();
  let closedAt: number | null = null;
  if (!(early instanceof Error)) {
    await early.close();
    closedAt = process.uptime();
    if (early.answered() > 0) log(`The early listener answered ${early.answered()} hook calls with no decision.`);
  }
  // h291: the lifecycle of the service calls `process.exit` in the same call that ends `life.done`. Thus code after
  // `await started.life.done` does not run in a real process. The stop work (the hand-off of the detached jobs that wait,
  // the close of the store, the removal of the discovery file) runs in a stop phase. The phase runs before the exit.
  let stopWork = async (): Promise<void> => undefined;
  const started = await runProcedureHost({
    name: "headroom",
    mode: options.mode ?? "foreground",
    declare: (svc, procedureHost) => {
      svc.onPhase(STOP_WORK_PHASE, () => stopWork());
      tailnetPart?.declare(svc, procedureHost);
    },
    // The tools of headroom come before the gateway, because their path /mcp/headroom is below the path of the gateway.
    host: withTailnetFace(withFaces(base, { tools: toolsFace({ version: daemonVersion() }), mcp: gateway.face(), dashboard: dashboardFace(), hook: hookFace({
        status: () => engine.status(),
        native: async (command, cwd, sessionId) => {
          let session = "a session that headroom does not know";
          const record: RefusalLog["record"] = (entry) => (session = engine.recordNativeRefusal(entry).session ?? session);
          const long = await gateCheck(nativeImages, { command, cwd, budgetMs: HOOK_MEASURE_BUDGET_MS }, "hook", { sessionId }, { ...refusalLog, record });
          if (long === null) return null;
          const refusal = longPathRefusal(long);
          log(`The hook refused a command of ${session} for a long native path (H203): ${refusal.slice(0, 400)}`);
          return refusal;
        },
        links: async (command, cwd) => {
          const refusal = await linkGate.refusal(command, cwd);
          if (refusal !== null) log(`The hook refused a command for a link between checkouts (H223): ${refusal.slice(0, 400)}`);
          return refusal;
        },
        // H209: the guard of foreground runs adds the time that past runs of the job or of its key took.
        runTime: hookRunTime(engine),
        // A session gets the jobs that stopped before their end, and its detached jobs that did not start, with the command
        // that starts each one again.
        // H294: a session with many starts outside its jobs gets a notice while leases wait for the start cap. A session
        // with a job over its lease gets a notice too.
        notice: (sessionId) => {
          const holder = engine.sessionName(sessionId);
          const stopped = holder === null ? null : stoppedNotices.take(holder);
          if (stopped !== null) {
            log(`The hook gave the notice of a stopped job to the session ${sessionId}.`);
            return { kind: "job-stopped", text: stopped };
          }
          const noRun = holder === null ? null : noRunNotices.take(holder);
          if (noRun !== null) {
            log(`The hook gave the notice of a job that did not start to the session ${sessionId}.`);
            return { kind: "no-run", text: noRun };
          }
          return sessionNotice(engine, sessionId, log);
        },
      }),
    })),
    log,
    // The context of the traces and the metrics, with the resource of the daemon and the export. The last stop phase
    // flushes and stops it.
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

  // H294: the metrics of the start cap come after the start of the telemetry, so they use its meter provider. Each pass
  // also goes to the log.
  const capMetrics = startCapMetrics(() => engine.startCapStatus(), (lease) => engine.expectedStartRate(lease));
  // The errors of the forecast of the cap: the start rate of each lease, and the kernel pools of each hour.
  const offCapChange = engine.onChange((changed) => capMetrics.changed(changed));
  const offPoolForecast = engine.onPoolForecast((error) => capMetrics.poolForecast(error));
  // The first failed read of each kind of the grant gauges gives a line with the trace ids of its error record.
  const gaugeReadFailed: ReadFailureReport = ({ name, message, id, attributes }) => {
    log(`headroom cannot read the ${attributes?.[READ_SOURCE_ATTRIBUTE]} for its gauges: ${name}: ${message} (error record ${id})`);
  };
  // h296: the pooled margin beside the room of the holds, also as a shadow under the rule of the holds.
  const poolMetrics = grantMetrics(() => engine.grantPool(), undefined, gaugeReadFailed);
  // h308: the stated memory and the holds of the granted leases, beside the metrics of the grant policy.
  const longHoldMetrics = holdMetrics(() => engine.holdView(), undefined, gaugeReadFailed);
  // The engine that picks the next lease. Each new difference from the rules of the broker is also a line of the log.
  const enginePickMetrics = queueEngineMetrics(() => engine.queueEngineView(), undefined, gaugeReadFailed);
  const offEngineDifference = engine.onEngineDifference((event) => log(engineDifferenceLine(event)));
  // h316: the head wait in force, the first request that keeps its place and the backfill starts ahead of it.
  const queueHeadMetrics = headMetrics(() => engine.headView());
  engine.onHeadHold((hold) => queueHeadMetrics.ended(hold));
  // The part of the read and written bytes with no owner.
  const unownedMetrics = ioMetrics(() => engine.unownedIo());
  // The starts that the trace of the process starts missed, by the reason.
  const missedMetrics = missedStartMetrics(() => engine.startMisses());
  // The processes that the daemon started itself, by its path.
  const ownMetrics = ownStartMetrics(() => ownStarts.read());
  // The jumps of the kernel memory in RAM, and the size of the last one.
  const jumpMetrics = kernelJumpMetrics(() => engine.kernelJumps());
  const driveMetrics = diskTrendMetrics(() => engine.diskTrends());
  // The bytes and the busy time of each drive.
  const speedMetrics = diskSpeedMetrics(() => engine.driveSpeeds().counters());
  const flaggedMetrics = readerMetrics(() => engine.flaggedReaders());
  // The time that is left before the end of each certificate, trust, token and key.
  const endMetrics = expiryMetrics(() => engine.expiries());
  // The epoch of this start and the sequence of the last decision: a box refuses a message with an older number.
  const numberMetrics = grantNumberMetrics(() => engine.grantNumber());
  // H332: a new or a restored store has a new id, so its first numbers are newer in each box.
  recordStoreStart(engine.grantNumber());
  // H333: the room from the parent, and the memory of each box of this host.
  const roomGauges = roomMetrics(engine, undefined, undefined, gaugeReadFailed);
  // H72: the largest places of the last disk report, and what each drive lost since the report before it.
  const diskGauges = diskReportMetrics(() => readSummary(diskReportPath()), undefined, gaugeReadFailed);
  // H40: the calls that each budget of GitHub has left, from the last read.
  const githubGauge = githubMetrics(() => github.last);
  // H10: the use and the room of each budget outside the computer, from the last read.
  const outsideGauges = outsideMetrics(() => lastStatuses(outside, outsideSettings));
  // H39: the waiting leases of each condition, and the state of the network.
  const conditionsMetrics = conditionMetrics(engine);
  const trendsMetrics = trendMetrics(engine);
  // Each young lease with a use above the hold of its kind is a count and a line of the log.
  const breakMetrics = kindBreakMetrics();
  const offKindBreak = engine.onKindBreak((event) => {
    breakMetrics.broke(event);
    log(kindBreakLine(event));
  });
  // h305: the inner leases that wait, and the wait of each inner lease. With claims, an inner job does not wait.
  // h243: the counts of the lease trees go with the waits of the inner leases.
  // The count of the jobs whose client ended with no release.
  // The parts of the memory of the daemon itself, beside its samples in the store.
  const offSelfMemoryMetrics = selfMemoryMetrics();
  const offCodeMetrics = codeMetrics(() => code.status());
  const offStoppedMetrics = stoppedMetrics(() => stoppedNotices.stopped);
  // The readings of the computer for the sink: the memory, the stalls, the starts, the drives, the leases and the waits.
  const readingsMetrics = readingMetrics(() => readingsOf(engine.status(), computer));
  const leaseInnerMetrics = innerMetrics(() => ({ ...engine.innerWaits(), ...engine.leaseTree() }));
  const offInnerChange = engine.onChange((changed) => leaseInnerMetrics.changed(changed));
  // The end of an outer lease stops the jobs of its inner leases: a span, the counts and a line in the log for each stop. The
  // gauges give the job processes that run with no lease.
  const innerStops = innerStopTelemetry(() => engine.leaseless());
  const offInnerStop = engine.onInnerStop((event) => {
    innerStops.record(event);
    const line = innerStopText(event);
    if (line !== null) log(line);
  });
  // The end of a client that another process stopped: the daemon stops the processes that the client left.
  const endedClients = new EndedClients({ stop: async (client) => (await platformOf()?.stopEndedClient({ ...client, keep: engine.clientPids() })) ?? [], log });
  engine.onChange((changed) => void endedClients.changed(changed));
  // The wait of each lease, and the count of the jobs that end with no run, by cause.
  const queueWaitMetrics = queueMetrics(Date.now());
  // A canary lease is not work, so its wait is not in the waits of the jobs. The canary has its own metrics.
  engine.onChange((changed) => queueWaitMetrics.changed(changed.filter((lease) => lease.holder !== CANARY_HOLDER)));
  // The safe stop: a trace for each new decision on a listed program, the counts, and a line in the log for each result.
  const offFault = engine.onFault(engineFaults());
  const unread = unreadMetric(() => engine.unreadProcesses());
  const traceCost = traceMetrics(() => engine.traceCost());
  const recordSafeStop = safeStopTelemetry();
  const offSafeStop = engine.onSafeStop((event) => {
    recordSafeStop(event);
    if (event.record !== null) log(safeStopText(event.record));
  });
  // Each cycle of waits that the broker ended: one trace and one count. The alert of the engine names the jobs.
  const offCycle = engine.onCycle(cycleTelemetry());
  // The parts of each ended wait by cause.
  const offWaitEnd = engine.onWaitEnd(waitCauseMetrics());
  // The detached jobs that waited when the daemon before this one stopped with no hand-off. This comes before the first tick.
  const restores = deferred.restore();
  restoreMetrics()(restores);
  const restored = restoreLine(restores);
  if (restored !== null) log(restored);
  // H183: a trace for each result of the automatic reap, the gate with its counts, and a line in the log for each result.
  const reapMetrics = reapTelemetry(engine);
  const offAutoReap = engine.onAutoReap((event) => {
    reapMetrics.record(event);
    log(autoReapText(event));
  });
  // Each git worktree remove of the start trace: a trace, the counts, and a line in the log for a tree that held a link.
  const recordRemoval = removalTelemetry();
  const offRemoval = engine.onWorktreeRemoval((record) => {
    recordRemoval(record);
    if (record.links > 0) log(removalText(record));
  });
  // The lock on the list of the safe stop: a span, a count and a line in the log for each change and for each refusal.
  const recordSafeStopList = safeStopListTelemetry();
  const offSafeStopList = engine.onSafeStopList((event) => {
    recordSafeStopList(event);
    log(event.refused === null ? safeStopListText(event) : `The safe stop did not get ${event.added.join(", ")} from ${event.by ?? "a caller with no name"}: ${event.refused}.`);
  });
  const offCapHold = engine.onCapHold((hold) => {
    capMetrics.hold(hold);
    if (hold.outcome === "passed") log(`The start cap gave a pass to the lease ${hold.leaseId} (${hold.job.slice(0, 120)} of ${hold.holder}) after ${Math.round(((hold.until ?? hold.since) - hold.since) / 1000)} s of wait (H294).`);
  });
  // H333: the parent of this broker, from `parent.json`. The broker gets its room before a client finds this daemon. With a bad
  // file, the broker keeps the room of its store.
  const parent = loadParent(parentPath());
  if (parent instanceof Error) log(`headroom sends no report to a parent: ${parent.message}.`);
  else if (parent !== null) {
    link = new RoomLink({ engine, settings: parent, connection: parentConnection(parent), log });
    const started = link;
    if (started.start()) {
      log(`headroom reports to its parent ${parent.parent} at ${parent.endpoint} as the box ${parent.box}`);
      // H336: the canary also goes through the level of the host.
      hostHops.push({ name: "host", round: () => started.round() });
    }
  }
  await announceDaemon({ pid: process.pid, endpoint: `http://${host}:${port}/api`, token, startedAt: new Date().toISOString() }, planned);
  log(`headroom runs at http://${host}:${port}/api (process ${process.pid})`);
  for (const line of codeStartLines(code.status())) log(line);
  const seconds = (value: number): string => `${value.toFixed(1)} s`;
  log(
    `The start took ${seconds(process.uptime())} from the start of the process: the early listener at ${early instanceof Error ? "no bind" : seconds(earlyAt)}, the engine at ${seconds(engineAt)}, the close of the early listener at ${closedAt === null ? "no close" : seconds(closedAt)}.`,
  );
  log(
    `The process started ${seconds(earlyAfterBoot - earlyAt)} after the boot of the computer. ${early instanceof Error ? "The early listener did not bind the port." : `The early listener bound the port ${seconds(earlyAfterBoot)} after the boot.`}`,
  );
  if (unclean !== null) {
    // H193: a bugcheck is an unclean stop. The starts of its last 2 minutes stay in a file after the 24 hours of the log. H206:
    // a worker thread reads them after the bind, so the hook and the procedures answer during the read.
    keepStartsBeforeStop({ path: startLogPath(), folder: headroomHome(), before: startedAt }).then(
      (kept) => {
        if (kept !== null) log(`The ${kept.starts} starts of the 2 minutes before the stop are in ${kept.file}.`);
      },
      (error: unknown) => log(`The starts before the stop were not kept: ${error instanceof Error ? error.message : String(error)}`),
    );
  }
  stopSelf = (reason) => void started.life.shutdown(reason, { code: 0 });
  // h291: a lease from the store whose client did not come back ends with a line in its log, so the log tells why.
  engine.onChange((changed) => deferred.noteEnded(changed));
  const ownBudget = ownBudgetCheck({ read: () => ownStarts.read(), note: (alert, forMs) => engine.note(alert, forMs), endNote: (id) => engine.endNote(id), log });
  // H199: the p99 lag of the start log over 24 hours, and the cause of each slow step of its writer.
  const startLag = startLagCheck({ path: startLogPath(), samples: (from, to) => readResourceSamples(databasePath(), from, to, SLOW_SAMPLE_IDS), log });
  const tick = (): void => {
    engine.tick();
    deferred.tick();
    idle.tick();
    // A read of Docker is due every 30 seconds. The reader skips the poll while a read runs.
    docker.poll();
    ownBudget();
    startLag.poll();
    certificates.poll().catch((error: unknown) => log(`The read of the certificates failed: ${error instanceof Error ? error.message : String(error)}`));
  };
  // The first admission runs at once, so the waiting leases from the store get the rules of this version without a wait.
  const ticks = startLoop({ name: "tick", everyMs: options.tickMs ?? 2000, firstMs: 0, onError: (error) => log(`The tick failed: ${error instanceof Error ? error.message : String(error)}`) }, tick);
  // H30: a power event sets the state of the engine and asks for a tick at once. The handler does not wait, because the
  // thread of Windows that gives the event waits for it.
  const unwatch = sampler.watchPower?.((event) => {
    engine.powerEvent(event);
    setImmediate(() => ticks.wake());
  }, log);
  // H19: a client that stopped before its release left the temp folder of its lease.
  const sweep = (): void => {
    try {
      const removed = engine.sweepJobTemp();
      if (removed.length > 0) log(`Removed the temp folders of ${removed.length} ended leases: ${removed.join(", ")}`);
    } catch (error) {
      log(`The sweep of the temp folders failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      engine.sweepLeaseEnds();
    } catch (error) {
      log(`The sweep of the end records failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const sweeps = startLoop({ name: "sweep", everyMs: SWEEP_EVERY_MS, firstMs: 0 }, sweep);
  // H175: the worktree cleanup runs in a child process each day, and early when a drive of a root is low.
  const roots = defaultRoots();
  const worktrees = new WorktreeSchedule({
    roots: () => roots,
    disks: () => engine.status().disks,
    autoClean: () => engine.config().worktreeAutoClean,
    key: () => worktreeRulesKey({ roots, idleMs: WORKTREE_IDLE_MS }),
    launch: launchClean(service.node, service.cli),
    record: () => readWorktreeRecord(),
    helperRan: (run) => ownStarts.helperRan(run),
    plan: () => readWorktreePlan(),
    note: (alert, forMs) => engine.note(alert, forMs),
    endNote: (id) => engine.endNote(id),
    log,
  });
  const worktreeChecks = startLoop(
    { name: "worktree-cleanup", everyMs: WORKTREE_CHECK_MS, onError: (error) => log(`The check of the worktree cleanup failed: ${error instanceof Error ? error.message : String(error)}`) },
    () => void worktrees.tick(),
  );
  // H72: the quick disk report runs in a child process each day, so the growth of a drive has the names of its writers.
  const diskReports = new DiskReportSchedule({
    report: () => readReport(diskReportPath()),
    launch: launchReport(service.node, service.cli),
    note: (alert, forMs) => engine.note(alert, forMs),
    endNote: (id) => engine.endNote(id),
    log,
  });
  const diskReportChecks = startLoop({ name: "disk-report", everyMs: WORKTREE_CHECK_MS, onError: (error) => log(`The check of the daily disk report failed: ${error instanceof Error ? error.message : String(error)}`) }, () => void diskReports.tick());
  monitor.start();
  // H336: the canary lease calls this daemon over HTTP, as each job does. A parent of this broker is one more hop when a
  // daemon can reach it.
  const canaryMs = options.canaryMs ?? CANARY_EVERY_MS;
  if (canaryMs > 0) {
    const own = connectTo({ pid: process.pid, endpoint: `http://${host}:${port}/api`, token, startedAt: "" });
    canary = new Canary({ hops: [{ name: "local", connect: () => own, isAlive: processIsAlive }, ...hostHops], log, note: (alert, forMs) => engine.note(alert, forMs), endNote: (id) => engine.endNote(id) });
    canary.start(canaryMs);
  }

  let stopped = false;
  stopWork = async () => {
    if (stopped) return;
    stopped = true;
    canary?.stop();
    link?.stop();
    offCapHold();
    offCapChange();
    offPoolForecast();
    offSafeStop();
    offCycle();
    offWaitEnd();
    offAutoReap();
    reapMetrics.stop();
    offRemoval();
    offKindBreak();
    offSafeStopList();
    capMetrics.stop();
    poolMetrics.stop();
    longHoldMetrics.stop();
    enginePickMetrics.stop();
    offEngineDifference();
    queueHeadMetrics.stop();
    unownedMetrics.stop();
    missedMetrics.stop();
    jumpMetrics.stop();
    driveMetrics.stop();
    speedMetrics.stop();
    startLag.stop();
    flaggedMetrics.stop();
    endMetrics.stop();
    ownMetrics.stop();
    ownStarts.stop();
    offFault();
    unread.stop();
    traceCost.stop();
    numberMetrics.stop();
    roomGauges.stop();
    diskGauges.stop();
    githubGauge.stop();
    outsideGauges.stop();
    conditionsMetrics.stop();
    trendsMetrics.stop();
    offSelfMemoryMetrics();
    offCodeMetrics();
    offStoppedMetrics();
    offInnerChange();
    leaseInnerMetrics.stop();
    readingsMetrics.stop();
    offInnerStop();
    innerStops.stop();
    unwatch?.();
    ticks.stop();
    sweeps.stop();
    worktreeChecks.stop();
    diskReportChecks.stop();
    monitor.stop();
    // H64: a planned stop gives each waiting job a client, so the job waits for the next daemon. The transports closed
    // in an earlier phase, so a client does not reach this daemon. It waits for the next daemon.
    const waiting = deferred.size;
    deferred.handOff();
    if (waiting > 0) log(`The stop gave a client to ${waiting} detached jobs that wait (h291).`);
    engine.close();
    await removeDiscovery();
  };
  await started.life.done;
  // A lifecycle with a process port that does not exit (a test) comes here. The work runs one time only.
  await stopWork();
  return started.life.errors.length > 0 ? 1 : 0;
}

/** The size at which the log file moves to `<file>.1`. */
const LOG_LIMIT = 1024 * 1024;

/** This function gives the size of a file, or 0 when the file does not exist. */
function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * This function gives a log that adds each line to a file, with the time. At `limit` bytes, the file moves to `<file>.1`.
 * When the move fails, the log reads the real size of the file and writes the line all the same.
 */
export function fileLog(path: string, limit: number = LOG_LIMIT): (line: string) => void {
  let size = sizeOf(path);
  return (line) => {
    const text = `${new Date().toISOString()} ${line}\n`;
    try {
      if (size + text.length > limit) {
        try {
          renameSync(path, `${path}.1`);
          size = 0;
        } catch {
          // Another process removed the file, moved it or holds it open.
          size = sizeOf(path);
        }
      }
      appendFileSync(path, text);
      size += text.length;
    } catch {
      // A log that cannot write does not stop the daemon.
    }
  };
}
