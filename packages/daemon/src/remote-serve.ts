/**
 * The service of the worker: `headroom worker serve`. It hosts the procedures of `RemoteWorker` on the address of the tailnet.
 * Each call needs the token of `worker.json`, and each call is a span in the trace of its caller.
 */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { nodeRunner } from "@headroom/core";
import { errorMessage } from "@mark1russell7/text";
import { createProcedure, zodAdapter, type AnyProcedure } from "@procedures/client";
import { peerHostOptions, type ProcedureHostOptions } from "@procedures/peer";
import { runProcedureHost } from "@procedures/server";
import { z } from "zod";
import { withTraceWords } from "@mark1russell7/otel-ts/trace-words";
import { connect } from "./client.ts";
import { daemonPolicy, daemonRegistry } from "./serve-parts.ts";
import { headroomHome, otelEnvPath, workerPath } from "./paths.ts";
import { AppendInput, JobInput, OfferInput, OpenInput, parseWorker, ReadInput, RemoteWorker, ResultInput, type WorkerSettings } from "./remote-worker.ts";
import { daemonVersion, exportProcessors, startTelemetry, withDiagnostics } from "./telemetry.ts";

/** The holder of the leases of the remote jobs. */
export const REMOTE_HOLDER = "remote";

/** This function makes one procedure of the worker. */
function step<I>(name: string, input: z.ZodType<I>, description: string, writes: boolean, handler: (input: I) => unknown): AnyProcedure {
  return createProcedure()
    .path(["remote", name])
    .input(zodAdapter<I>(input))
    .output(zodAdapter<unknown>(z.custom(() => true)))
    .meta({ description, args: [], output: "json", effects: { reads: ["headroom"], writes: writes ? ["headroom"] : [], destructive: false } })
    .handler(async (value: I) => handler(value))
    .build() as AnyProcedure;
}

/** This function gives the procedures of a worker. */
export function remoteProcedures(worker: RemoteWorker): AnyProcedure[] {
  return [
    step("offer", OfferInput, "Tell when a job can start on this worker, and which of its commits the worker has. It makes no lease.", false, (input) => worker.offer(input)),
    step("open", OpenInput, "Open a job: its command, its amounts and the size of its pack. The answer has the id of the job.", true, (input) => worker.open(input)),
    step("append", AppendInput, "Add a chunk to the pack of a job. The answer has the offset of the next chunk.", true, (input) => worker.append(input)),
    step("start", JobInput, "Start a job after its last chunk. The worker makes its files ready, and then runs its command under a lease.", true, ({ id }) => worker.begin(id)),
    step("read", ReadInput, "Give the state of a job and its output from an offset. It waits a short time for new output.", false, (input) => worker.read(input)),
    step("result", ResultInput, "Give a part of a file that the open of the job named, after the end of the job.", false, (input) => worker.result(input)),
    step("stop", JobInput, "Stop a job and remove its folder. After the end of a job, it only removes the folder.", true, ({ id }) => worker.stop(id)),
  ];
}

/** This function gives the command that runs a job file under a lease of the daemon of this computer. */
export function leaseCommand(file: string, input: OpenInput): readonly string[] {
  const { memory, cpu } = input.amounts;
  return [
    process.execPath,
    join(import.meta.dirname, "cli.ts"),
    "run",
    ...(memory === undefined ? [] : ["--mem", `${memory}m`]),
    ...(cpu === undefined ? [] : ["--cpu", String(cpu)]),
    ...(input.diskMb === undefined ? [] : ["--disk", `${Math.ceil(input.diskMb)}m`]),
    ...(input.limit && (memory !== undefined || cpu !== undefined) ? ["--limit"] : []),
    ...["--holder", REMOTE_HOLDER, "--job", input.job, "--wait", `${input.waitMs}ms`, "--no-auto-slot", "--"],
    ...[process.execPath, join(import.meta.dirname, "remote-job.ts"), file],
  ];
}

/** This function gives the options of the host of a worker. */
export function workerHost(worker: RemoteWorker, settings: Pick<WorkerSettings, "address" | "port" | "token">): ProcedureHostOptions {
  return peerHostOptions({ id: `headroom-worker-${process.pid}`, transports: [{ type: "http", port: settings.port, host: settings.address, basePath: "/api" }], registry: daemonRegistry(remoteProcedures(worker)), policy: daemonPolicy(settings.token) }, "headroom-worker");
}

/** The options of `serveWorker`. */
export interface ServeWorkerOptions {
  readonly log: (line: string) => void;
  readonly mode?: "foreground" | "background" | undefined;
}

/** This function runs the worker until a signal stops it. It gives the exit code. */
export async function serveWorker(options: ServeWorkerOptions): Promise<number> {
  const log = withDiagnostics(withTraceWords(options.log));
  if (process.platform === "win32") {
    log("headroom has no worker on Windows: a stop there does not reach each process of a job.");
    return 1;
  }
  let settings: WorkerSettings;
  try {
    settings = parseWorker(readFileSync(workerPath(), "utf8"));
  } catch (error) {
    log(`The worker did not start, because ${workerPath()} is not usable: ${errorMessage(error)}`);
    return 1;
  }
  const signals = await exportProcessors(otelEnvPath());
  if (signals.problem !== undefined) log(`The worker does not export its readings: ${signals.problem}`);
  // A job has a home folder of its own, so the variable names the folder of the daemon.
  const env = { ...process.env, HEADROOM_HOME: headroomHome() };
  const worker = new RemoteWorker({ settings, git: nodeRunner(), broker: connect, commandOf: ({ file, input }) => leaseCommand(file, input), env, log });
  const started = await runProcedureHost({
    name: "headroom-worker",
    mode: options.mode ?? "foreground",
    declare: (svc) => svc.onPhase("tear down dependencies", () => worker.close()),
    host: workerHost(worker, settings),
    log,
    telemetry: () =>
      startTelemetry({
        version: daemonVersion(),
        hostName: hostname(),
        spanProcessors: signals.spanProcessors,
        ...(signals.meterProvider === undefined ? {} : { meterProvider: signals.meterProvider }),
        ...(signals.loggerProvider === undefined ? {} : { loggerProvider: signals.loggerProvider }),
      }),
  });
  if (started.life.state !== "running") {
    log("The worker did not start:");
    for (const error of started.life.errors) log(`  ${String(error)}`);
    await worker.close();
    await started.life.done;
    return 1;
  }
  worker.start();
  log(`The worker ${settings.name} takes jobs of ${settings.repositories.length} repositories at ${settings.address}:${settings.port}.`);
  await started.life.done;
  return started.life.errors.length > 0 ? 1 : 0;
}
