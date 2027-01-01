import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BAD_SETTINGS, nodeRunner } from "@headroom/core";
import { errorKind } from "@mark1russell7/otel-ts/error-kind";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { createProcedureHost } from "@procedures/peer";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NoAnswer } from "./call-limit.ts";
import { NOT_STARTED } from "./cancel-cli.ts";
import { connectTo, type Connection } from "./client.ts";
import { repositoryCopies } from "./fixtures/repository-copies.ts";
import { startTestDaemon } from "./fixtures/test-daemon.ts";
import { loadPool, parseWorkers, REMOTE_LOST_EVENT, REMOTE_PLACE_SPAN, REMOTE_RUN_SPAN, runRemote, type Pool, type RemoteRunOptions } from "./remote-run.ts";
import { leaseCommand, workerHost } from "./remote-serve.ts";
import { parseWorker, REMOTE_ENDED_EVENT, REMOTE_JOB_SPAN, REMOTE_JOBS_METRIC, REMOTE_OPEN_METRIC, REMOTE_PACK_METRIC, REMOTE_PREPARE_METRIC, REMOTE_PREPARE_SPAN, RemoteWorker, type OpenInput, type RemoteWorkerOptions } from "./remote-worker.ts";
import { remoteOption } from "./run-options.ts";
import { startTelemetry } from "./telemetry.ts";

// A run on another computer over HTTP, with real git and real processes: the caller, its files, the worker and the results.

const TOKEN = "token-of-the-worker-for-the-remote-test-0123456789";
const REPOSITORY = "github.com/example/app";
const runner = nodeRunner();
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@example.com", "-c", "core.autocrlf=false", "-c", "maintenance.auto=false", ...args], { cwd, encoding: "utf8" }).trim();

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

const copies = repositoryCopies((app) => {
  mkdirSync(join(app, "src"));
  git(app, "init", "-q", "-b", "main");
  git(app, "remote", "add", "origin", "https://github.com/Example/App.git");
  writeFileSync(join(app, "src", "a.txt"), "committed\n");
  git(app, "add", "-A");
  git(app, "commit", "-q", "-m", "first");
});

// git writes one file for each of its processes into this folder, so the last test counts the starts of the file.
let traces = "";
beforeAll(() => {
  traces = mkdtempSync(join(tmpdir(), "headroom-traces-"));
  vi.stubEnv("GIT_TRACE2_EVENT", traces);
});
afterAll(() => {
  vi.unstubAllEnvs();
  copies.remove();
  rmSync(traces, { recursive: true, force: true, maxRetries: 5 });
});

/** A repository with a committed file, a changed file and a new file. */
function repo(): { root: string; app: string } {
  const root = mkdtempSync(join(tmpdir(), "headroom-remote-"));
  stops.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const app = join(root, "app");
  copies.into(app);
  writeFileSync(join(app, "src", "a.txt"), "changed\n");
  writeFileSync(join(app, "src", "new.txt"), "new\n");
  return { root, app };
}

/** A daemon that gives one answer to each dry tick. */
const daemonWith = (answer: object): Pick<Connection, "call"> => ({ call: async <T>(): Promise<T> => answer as T });
const ROOM = daemonWith({ fits: true, state: "granted", reason: null, startInMs: 0 });
const FULL = daemonWith({ fits: false, state: "waiting", reason: "waits for memory", startInMs: 600_000 });

/** The inner process of a job with no lease. The test of the lease uses the real command. */
const noLease: RemoteWorkerOptions["commandOf"] = ({ file }) => [process.execPath, join(import.meta.dirname, "remote-job.ts"), file];

interface TestWorker {
  readonly worker: RemoteWorker;
  readonly folder: string;
  readonly endpoint: string;
  readonly pool: Pool;
  readonly lines: string[];
}

async function serve(root: string, more: Partial<Omit<RemoteWorkerOptions, "settings">> & { settings?: Partial<RemoteWorkerOptions["settings"]> } = {}): Promise<TestWorker> {
  const folder = join(root, "worker");
  const lines: string[] = [];
  const { settings, ...options } = more;
  const worker = new RemoteWorker({
    git: runner,
    broker: () => ROOM,
    commandOf: noLease,
    log: (line) => lines.push(line),
    ...options,
    settings: { name: "w1", folder, has: [], repositories: [{ id: REPOSITORY }], maxJobs: 2, maxRunMinutes: 60, maxPackMb: 64, maxOutputMb: 8, maxResultMb: 8, ...settings },
  });
  stops.push(() => worker.close());
  const host = createProcedureHost({ ...workerHost(worker, { address: "127.0.0.1", port: 4999, token: TOKEN }), listen: undefined });
  const server = createServer((req, res) => {
    if (!host.handler(req, res)) res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => new Promise<void>((resolve) => (server.close(() => resolve()), server.closeAllConnections())));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return { worker, folder, endpoint, lines, pool: { local: { has: [] }, workers: [{ name: "w1", mbps: 100, connection: connectTo({ pid: 0, endpoint, token: TOKEN, startedAt: "" }) }] } };
}

interface Ran {
  readonly code: number | null;
  readonly output: string;
  readonly said: string;
}

async function runFrom(cwd: string, pool: Pool | Error, script: string, more: Partial<Omit<RemoteRunOptions, "option" | "job">> & { option?: Partial<RemoteRunOptions["option"]>; job?: Partial<RemoteRunOptions["job"]> } = {}): Promise<Ran> {
  const output: Buffer[] = [];
  const said: string[] = [];
  const { option, job, ...rest } = more;
  const code = await runRemote({
    daemon: FULL,
    git: runner,
    pool,
    output: (bytes) => output.push(Buffer.from(bytes)),
    say: (line) => said.push(line),
    lostMs: 500,
    ...rest,
    option: { worker: null, needs: { os: process.platform }, results: [], install: true, ...option },
    job: { command: [process.execPath, "-e", script], cwd, job: "tests", amounts: { memory: 100, cpu: 1 }, holder: "h", limit: false, waitMs: 60_000, ...job },
  });
  return { code, output: Buffer.concat(output).toString("utf8"), said: said.join("\n") };
}

const jobsOf = (folder: string): string[] => readdirSync(join(folder, "jobs"));

/** The tests of the runs on a worker that ran. Each of them starts git. */
let runs = 0;
describe.skipIf(process.platform === "win32")("a run on a worker", () => {
  beforeEach(() => {
    runs += 1;
  });
  it("runs on the changed files in the folder of the caller, and gives the output, the exit code and the named file", async () => {
    const { root, app } = repo();
    const { pool, folder } = await serve(root);
    const script = `
      const fs = require("node:fs");
      console.log(fs.readFileSync("a.txt", "utf8") + fs.readFileSync("new.txt", "utf8"));
      console.log(require("node:child_process").execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }));
      console.log("home=" + process.env.HOME + " secret=" + process.env.SECRET_OF_THE_WORKER);
      console.error("to the error output");
      fs.mkdirSync("out"); fs.writeFileSync("out/report.bin", Buffer.alloc(700_000, 7));
      process.exit(3);`;
    const ran = await runFrom(join(app, "src"), pool, script, { option: { results: ["out/report.bin", "out/none.txt"] } });
    expect(ran.code).toBe(3);
    expect(ran.output).toContain("changed\nnew\n");
    expect(ran.output).toContain(" M src/a.txt\n?? src/new.txt");
    expect(ran.output).toContain("to the error output");
    expect(ran.output).toMatch(/home=.*\/worker\/jobs\/[0-9a-f-]+\/home secret=undefined/);
    expect(readFileSync(join(app, "src", "out", "report.bin"))).toEqual(Buffer.alloc(700_000, 7));
    expect(ran.said).toContain("runs on w1");
    expect(ran.said).toContain("no result out/none.txt: the job did not write it");
    // The folder of the job is gone, and the clone stays for the next job.
    expect(jobsOf(folder)).toEqual([]);
    expect(readdirSync(join(folder, "clones"))).toEqual(["github.com+example+app.git"]);
  });

  it("sends no pack for the files that the worker has from the job before", async () => {
    const { root, app } = repo();
    const { pool } = await serve(root);
    const calls: { path: string; input: { packBytes?: number } }[] = [];
    const first = pool.workers[0]?.connection as Connection;
    const counted: Pool = { ...pool, workers: [{ name: "w1", mbps: 100, connection: { call: (path, input) => (calls.push({ path: path.join("."), input: input as { packBytes?: number } }), first.call(path, input)) } }] };
    for (let i = 0; i < 2; i++) expect(await runFrom(app, counted, "process.exit(0)")).toMatchObject({ code: 0 });
    const opens = calls.filter((call) => call.path === "remote.open");
    expect(opens[0]?.input.packBytes).toBeGreaterThan(0);
    expect(opens[1]?.input.packBytes).toBe(0);
    expect(calls.filter((call) => call.path === "remote.append")).toHaveLength(1);
  });

  it("does not ask a worker when the job starts here now, and stays here when the worker starts it later", async () => {
    const { root, app } = repo();
    const asked: string[] = [];
    const pool: Pool = { local: { has: [] }, workers: [{ name: "w1", mbps: 100, connection: { call: async <T>(path: readonly string[]) => (asked.push(path.join(".")), { machine: "x", os: process.platform, has: [], startInMs: 900_000, reason: null, have: null, prepareMs: 60_000 } as T) } }] };
    expect(await runFrom(app, pool, "", { daemon: ROOM })).toMatchObject({ code: null });
    expect(asked).toEqual([]);
    const later = await runFrom(app, pool, "");
    expect(later.code).toBeNull();
    expect(later.said).toContain("runs on this computer");
    expect(asked).toEqual(["remote.offer"]);
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps an auto job here for each refusal, and never runs a job of a named worker here", async () => {
    const { root, app } = repo();
    const { pool } = await serve(root, { settings: { repositories: [{ id: "github.com/example/other" }] } });
    const cases: [Partial<Parameters<typeof runFrom>[3]> & object, Pool | Error, RegExp][] = [
      [{}, pool, /does not serve github\.com\/example\/app/],
      [{}, new Error("workers.json is not usable: x"), /workers\.json is not usable/],
      [{ job: { amounts: { memory: 1, browser: 1 } } }, pool, /the slot browser is only for/],
      [{ offerMs: 50 }, { ...pool, workers: [{ name: "w1", mbps: 1, connection: { call: () => new Promise(() => undefined) } }] }, /gives no answer/],
    ];
    for (const [more, own, reason] of cases) {
      expect((await runFrom(app, own, "", more)).code).toBeNull();
      const named = await runFrom(app, own, "", { ...more, option: { worker: "w1" } });
      expect(named.code).toBe(NOT_STARTED);
      expect(named.said).toMatch(reason);
    }
    expect((await runFrom(app, pool, "", { option: { worker: "w9" } })).said).toContain("workers.json has no worker w9");
    writeFileSync(join(app, "secrets.yaml"), "x");
    expect(await runFrom(app, pool, "")).toMatchObject({ code: null, said: expect.stringContaining("looks like a secret") });
  });

  it("starts nothing when no computer has the needs of the job", async () => {
    const { root, app } = repo();
    const { pool } = await serve(root, { settings: { zone: "leases", has: ["browser"] } });
    expect(await runFrom(app, pool, "process.exit(0)", { option: { needs: { zone: "leases", has: ["browser"] } } })).toMatchObject({ code: 0 });
    const none = await runFrom(app, pool, "", { option: { needs: { zone: "leases", has: ["gpu"] } } });
    expect(none.code).toBe(NOT_STARTED);
    expect(none.said).toContain("w1: it does not have gpu");
  });

  it("stops each process of the job when the caller stops, and when the caller is gone", async () => {
    const capture = capturedContext();
    const { root, app } = repo();
    let now = Date.now();
    const { pool, worker, folder, lines } = await serve(root, { now: () => now, idleMs: 60_000 });
    const mark = join(root, "alive");
    // The child of the job writes the mark again and again, so the mark tells if a process is left. It ignores the stop signal.
    const script = `const child = 'process.on("SIGTERM", () => {}); setInterval(() => require("node:fs").appendFileSync(${JSON.stringify(mark)}, "x"), 20)'; require("node:child_process").spawn(process.execPath, ["-e", child], { stdio: "ignore" }); setInterval(() => {}, 1000); console.log("ready")`;
    const size = (): number => (existsSync(mark) ? readFileSync(mark).length : 0);
    const written = async (): Promise<void> => {
      for (let i = 0; i < 200 && size() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(size()).toBeGreaterThan(0);
    };
    const quiet = async (): Promise<void> => {
      const before = size();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(size()).toBe(before);
    };
    const stop = new AbortController();
    const running = runFrom(app, pool, script, { stop: stop.signal });
    await written();
    const from = performance.now();
    stop.abort();
    expect((await running).code).toBe(130);
    // The stop does not wait for the end of the read, which takes 5 s with no output.
    expect(performance.now() - from).toBeLessThan(3000);
    await quiet();
    expect(jobsOf(folder)).toEqual([]);

    rmSync(mark);
    const connection = pool.workers[0]?.connection as Connection;
    const head = git(app, "rev-parse", "HEAD");
    const input: Partial<OpenInput> = { repository: REPOSITORY, commit: head, head, packBytes: 0, folder: "", command: [process.execPath, "-e", script], job: "lost", amounts: {} };
    const { id } = await connection.call<{ id: string }>(["remote", "open"], input);
    await connection.call(["remote", "start"], { id });
    await written();
    now += 61_000;
    await worker.sweep();
    await quiet();
    expect(jobsOf(folder)).toEqual([]);
    expect(lines.at(-1)).toMatch(/ended: lost, the caller read nothing/);
    await expect(connection.call(["remote", "read"], { id, offset: 0 })).rejects.toThrow(/has no job/);
    expect((await capture.spans()).filter((span) => span.name === REMOTE_JOB_SPAN).flatMap((span) => span.attributes["error.type"] ?? [])).toEqual(["aborted", "unavailable"]);
  });

  it("ends a job at the run limit, cuts a long output, and gives no file outside the folder of the job", async () => {
    const capture = capturedContext();
    const { root, app } = repo();
    symlinkSync("/etc/hostname", join(app, "link.txt"));
    let now = Date.now();
    const { pool, worker } = await serve(root, { now: () => now, settings: { maxRunMinutes: 1, maxOutputMb: 1 } });
    const loud = await runFrom(app, pool, `process.stdout.write("x".repeat(3_000_000))`, { option: { results: ["link.txt"] } });
    expect(loud.code).toBe(0);
    expect(loud.output.length).toBeLessThan(1024 * 1024 + 200);
    expect(loud.output).toContain("the output is longer than 1 MB");
    expect(loud.said).toContain("no result link.txt: it is a link out of the folder of the job");
    const running = runFrom(app, pool, `console.log("up"); setInterval(() => {}, 1000)`);
    const late = setInterval(() => ((now += 61_000), void worker.sweep()), 500);
    const ended = await running.finally(() => clearInterval(late));
    expect(ended.code).toBe(1);
    expect(ended.said).toContain("ran longer than 1 minutes");
    expect((await capture.spans()).filter((span) => span.name === REMOTE_JOB_SPAN).flatMap((span) => span.attributes["error.type"] ?? [])).toEqual(expect.arrayContaining(["timeout"]));
  });

  it("continues after lost answers, and tells an unknown end when the worker stays away", async () => {
    const { root, app } = repo();
    const { pool } = await serve(root);
    const real = pool.workers[0]?.connection as Connection;
    let calls = 0;
    let away = false;
    // Each second answer is lost after its call did its work.
    const flaky = {
      call: async <T>(path: readonly string[], input: unknown): Promise<T> => {
        if (away) throw new NoAnswer("lost");
        const answer = await real.call<T>(path, input);
        if (path[1] === "read") away = keepAway;
        if (["append", "start", "read"].includes(path[1] ?? "") && calls++ % 2 === 0) throw new NoAnswer("lost");
        return answer;
      },
    };
    let keepAway = false;
    const lossy: Pool = { ...pool, workers: [{ name: "w1", mbps: 100, connection: flaky }] };
    const ran = await runFrom(app, lossy, `for (let i = 0; i < 2000; i++) console.log(i)`);
    expect(ran.code).toBe(0);
    expect(ran.output).toBe(Array.from({ length: 2000 }, (_, i) => `${i}\n`).join(""));
    keepAway = true;
    const lost = await runFrom(app, lossy, "console.log(1); setTimeout(() => {}, 60_000)");
    expect(lost.code).toBe(1);
    expect(lost.said).toContain("is not known");
  });

  it("puts each lost answer on the span of the run, with the name of the call", async () => {
    const capture = capturedContext();
    const { root, app } = repo();
    const { pool } = await serve(root);
    const real = pool.workers[0]?.connection as Connection;
    let lost = 0;
    const once = {
      call: async <T>(path: readonly string[], input: unknown): Promise<T> => {
        if (path[1] === "start" && lost++ < 2) throw new NoAnswer("lost");
        return real.call<T>(path, input);
      },
    };
    expect(await runFrom(app, { ...pool, workers: [{ name: "w1", mbps: 100, connection: once }] }, "console.log(1)")).toMatchObject({ code: 0, output: "1\n" });
    const run = (await capture.spans()).find((span) => span.name === REMOTE_RUN_SPAN);
    const events = run?.events.filter((event) => event.name === REMOTE_LOST_EVENT) ?? [];
    expect(events.map((event) => event.attributes)).toEqual([{ "rpc.method": "start" }, { "rpc.method": "start" }]);
  });

  it("counts the rounds of its look for idle jobs, and stays up when one round fails", async () => {
    const capture = capturedContext();
    const { root } = repo();
    let broken = false;
    const { pool, worker, lines } = await serve(root, {
      now: () => {
        if (broken) throw new Error("no clock");
        return Date.now();
      },
    });
    const connection = pool.workers[0]?.connection as Connection;
    worker.start(20);
    broken = true;
    await vi.waitFor(() => expect(lines).toContain("The look for idle and late jobs failed: no clock"), 5000);
    broken = false;
    const head = "a".repeat(40);
    await expect(connection.call(["remote", "open"], { repository: REPOSITORY, commit: head, head, packBytes: 0, folder: "", command: ["true"], job: "j", amounts: {} })).resolves.toHaveProperty("id");
    const loops = (await capture.metricPoints()).filter((point) => point.attributes["loop.name"] === "remote-sweep");
    expect(loops.map((point) => point.name)).toEqual(expect.arrayContaining(["loop.rounds", "loop.failures"]));
  });

  it("tries again after a slow call that lost its answer, because the time starts at the first lost answer", async () => {
    const { root, app } = repo();
    const { pool } = await serve(root);
    const real = pool.workers[0]?.connection as Connection;
    let lost = 0;
    // The first read takes longer than `lostMs`, and then its answer is lost.
    const slow = {
      call: async <T>(path: readonly string[], input: unknown): Promise<T> => {
        const answer = await real.call<T>(path, input);
        if (path[1] !== "read" || lost > 0) return answer;
        lost += 1;
        await new Promise((resolve) => setTimeout(resolve, 700));
        throw new NoAnswer("lost");
      },
    };
    const ran = await runFrom(app, { ...pool, workers: [{ name: "w1", mbps: 100, connection: slow }] }, "console.log(1)");
    expect(lost).toBe(1);
    expect(ran).toMatchObject({ code: 0, output: "1\n" });
  });

  it("refuses a caller with no token, a path out of the tree, a wrong chunk and a pack over its limit", async () => {
    const capture = capturedContext();
    const { root, app } = repo();
    const { endpoint, pool, folder } = await serve(root);
    const head = git(app, "rev-parse", "HEAD");
    const open = { repository: REPOSITORY, commit: head, head, packBytes: 10, folder: "", command: ["true"], job: "j", amounts: {} };
    const stranger = connectTo({ pid: 0, endpoint, token: "x".repeat(40), startedAt: "" });
    await expect(stranger.call(["remote", "open"], open)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const connection = pool.workers[0]?.connection as Connection;
    for (const wrong of [{ folder: "../x" }, { folder: "/etc" }, { results: ["a/../../b"] }, { results: [".git/config"] }, { commit: "main" }, { repository: "github.com/a/../b" }, { command: [] }]) await expect(connection.call(["remote", "open"], { ...open, ...wrong })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(connection.call(["remote", "open"], { ...open, packBytes: 65 * 1024 * 1024 })).rejects.toThrow(/takes at most 64 MB/);
    const { id } = await connection.call<{ id: string }>(["remote", "open"], open);
    await expect(connection.call(["remote", "append"], { id, offset: 5, data: "AAAA" })).rejects.toThrow(/starts at 0/);
    await expect(connection.call(["remote", "append"], { id, offset: 0, data: Buffer.alloc(11).toString("base64") })).rejects.toThrow(/larger than its stated size/);
    await expect(connection.call(["remote", "start"], { id })).rejects.toThrow(/0 of 10 bytes/);
    // A pack that is no bundle ends the job, and the worker stays usable.
    await connection.call(["remote", "append"], { id, offset: 0, data: Buffer.alloc(10).toString("base64") });
    await connection.call(["remote", "start"], { id });
    let read = await connection.call<{ end: { outcome: string } | null }>(["remote", "read"], { id, offset: 0, waitMs: 5000 });
    while (read.end === null) read = await connection.call(["remote", "read"], { id, offset: 0, waitMs: 5000 });
    expect(read.end.outcome).toBe("failed");
    await connection.call(["remote", "open"], open);
    await expect(connection.call(["remote", "open"], open)).rejects.toThrow(/holds 2 of 2 jobs/);
    await connection.call(["remote", "stop"], { id });
    expect(jobsOf(folder)).toHaveLength(1);
    expect(await runFrom(app, pool, "process.exit(0)")).toMatchObject({ code: 0 });
    const failed = (await capture.spans()).filter((span) => span.attributes["error.type"] !== undefined);
    // Git gives an error for the pack, so the span of the files and the span of the job have the same kind.
    expect(failed.map((span) => [span.name, span.attributes["error.type"]])).toEqual(expect.arrayContaining([[REMOTE_PREPARE_SPAN, "command-failed"], [REMOTE_JOB_SPAN, "command-failed"]]));
  });

  it("gives one trace from the caller to the job, the metrics of the worker and a record for each end", async () => {
    const capture = capturedContext();
    const { root, app } = repo();
    const { pool, worker } = await serve(root);
    worker.start();
    const ran = await runFrom(app, pool, `console.log(process.env.TRACEPARENT)`);
    expect(ran.code).toBe(0);
    await runFrom(app, pool, "", { job: { cwd: app, command: [] } });
    const spans = await capture.spans();
    const find = (name: string): (typeof spans)[number] => spans.find((span) => span.name === name) as (typeof spans)[number];
    expect(find(REMOTE_PLACE_SPAN).attributes).toMatchObject({ "headroom.remote.worker": "w1", "headroom.remote.local": false });
    const run = find(REMOTE_RUN_SPAN);
    const job = find(REMOTE_JOB_SPAN);
    expect(run.attributes).toMatchObject({ "headroom.remote.worker": "w1", "process.exit.code": 0 });
    expect(job.spanContext().traceId).toBe(run.spanContext().traceId);
    expect(job.attributes).toMatchObject({ "headroom.remote.outcome": "done", "process.exit.code": 0, "headroom.remote.repository": REPOSITORY });
    expect(find(REMOTE_PREPARE_SPAN).parentSpanContext?.spanId).toBe(job.spanContext().spanId);
    // The job itself continues the trace. No attribute has the command, because an argument can hold a secret.
    expect(ran.output).toContain(`${job.spanContext().traceId}-${job.spanContext().spanId}`);
    expect(JSON.stringify(spans.map((span) => span.attributes))).not.toContain("TRACEPARENT");
    const names = new Set((await capture.metricPoints()).map((point) => point.name));
    for (const name of [REMOTE_JOBS_METRIC, REMOTE_OPEN_METRIC, REMOTE_PREPARE_METRIC, REMOTE_PACK_METRIC]) expect(names).toContain(name);
    const record = (await capture.logRecords()).find((each) => each.eventName === REMOTE_ENDED_EVENT);
    expect(record?.spanContext?.traceId).toBe(run.spanContext().traceId);
    expect(record?.attributes).toMatchObject({ "headroom.remote.outcome": "done" });
  });

  it("runs the job under a lease of the daemon of the worker", async () => {
    const { root, app } = repo();
    const home = join(root, "headroom");
    mkdirSync(home);
    const env = { ...process.env, HEADROOM_HOME: home };
    const daemon = await startTestDaemon({ cli: join(import.meta.dirname, "cli.ts"), home, env, args: ["--reserve", "1"], limitMs: 60_000 });
    stops.push(() => daemon.stop());
    const { pool } = await serve(root, { broker: () => connectTo(daemon.discovery), env, commandOf: ({ file, input }) => leaseCommand(file, input) });
    const ran = await runFrom(app, pool, `console.log("lease=" + process.env.HEADROOM_LEASE); process.exit(4)`, { job: { amounts: { memory: 64, cpu: 0.5 } } });
    expect(ran.output).toMatch(/lease=[0-9a-f-]{8}/);
    expect(ran.code).toBe(4);
  }, 90_000);

  it("gives the same rules at the command headroom run", async () => {
    const { root, app } = repo();
    const home = join(root, "headroom");
    mkdirSync(home);
    const cli = join(import.meta.dirname, "cli.ts");
    const env = { ...process.env, HEADROOM_HOME: home, HEADROOM_SETTINGS: home };
    const daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "1"], limitMs: 60_000 });
    stops.push(() => daemon.stop());
    const run = (...options: string[]) => spawnSync(process.execPath, [cli, "run", "--mem", "64m", ...options, "--", process.execPath, "-e", "console.log('ran here'); process.exit(5)"], { cwd: app, env, encoding: "utf8" });
    // With no workers.json, auto runs here and a named worker starts nothing.
    expect(run("--remote", "auto")).toMatchObject({ status: 5, stdout: expect.stringContaining("ran here") });
    expect(run("--remote", "w1")).toMatchObject({ status: NOT_STARTED, stdout: "", stderr: expect.stringContaining("workers.json") });
    expect(run("--remote", "auto", "--detach")).toMatchObject({ status: 2, stdout: "" });
  }, 90_000);
});

describe("the settings of the pool", () => {
  const settings = { name: "w1", address: "100.64.0.9", port: 4740, tokenFile: "/token", folder: "/var/lib/worker", repositories: [{ id: REPOSITORY, fetch: "https://github.com/example/app.git" }] };
  const local = () => ({ tailscale0: [{ address: "100.64.0.9" }] }) as never;
  const read = (value: object, token = TOKEN) => () => parseWorker(JSON.stringify(value), () => token, local);

  it.skipIf(process.platform === "win32")("takes a worker with its defaults, and refuses each wrong setting", () => {
    expect(read(settings)()).toMatchObject({ name: "w1", token: TOKEN, has: [], maxJobs: 2, maxRunMinutes: 60 });
    expect(read({ ...settings, address: "0.0.0.0" })).toThrow(/not an address of a tailnet/);
    expect(read({ ...settings, address: "100.64.0.8" })).toThrow(/no network interface/);
    expect(read({ ...settings, folder: "jobs" })).toThrow(/not an absolute path/);
    expect(read({ ...settings, repositories: [{ id: REPOSITORY, fetch: "https://user:pass@github.com/example/app.git" }] })).toThrow(/no credential/);
    expect(read({ ...settings, repositories: [] })).toThrow();
    expect(read({ ...settings, more: 1 })).toThrow();
    expect(read(settings, "short")).toThrow(/fewer than 32/);
  });

  it("takes only workers on the tailnet, each with its own name", () => {
    const worker = { name: "w1", endpoint: "http://100.64.0.9:4740/api", tokenFile: "/token" };
    const parse = (workers: object[]) => () => parseWorkers(JSON.stringify({ workers }), () => TOKEN);
    expect(parse([worker])()).toMatchObject({ local: { has: [] }, workers: [{ name: "w1", mbps: 100 }] });
    expect(parse([{ ...worker, endpoint: "http://192.168.1.4:4740/api" }])).toThrow(/address of a tailnet/);
    expect(parse([worker, worker])).toThrow(/same name/);
    expect(parse([{ ...worker, name: "auto" }])).toThrow(/not a name/);
    expect(loadPool(join(tmpdir(), "headroom-no-such-folder", "workers.json"))).toMatchObject({ message: expect.stringContaining("does not exist") });
    expect(loadPool("workers.json", () => "{")).toMatchObject({ message: expect.stringContaining("workers.json is not usable") });
    expect(errorKind(loadPool("workers.json", () => "{"))).toEqual(BAD_SETTINGS);
    const locked = (): string => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    };
    expect(errorKind(loadPool("workers.json", locked))).toEqual({ kind: "refused", action: "stop" });
  });

  it("reads the options of a remote run", () => {
    expect(remoteOption({})).toBeNull();
    expect(remoteOption({ remote: "auto" }, "linux")).toEqual({ worker: null, needs: { os: "linux" }, results: [], install: true });
    expect(remoteOption({ remote: "w1", os: "linux", zone: "leases", needs: ["browser, gpu"], result: ["out\\a.txt"], "no-install": true }, "win32")).toEqual({ worker: "w1", needs: { os: "linux", zone: "leases", has: ["browser", "gpu"] }, results: ["out/a.txt"], install: false });
    for (const wrong of [{ zone: "x" }, { result: ["a"] }, { remote: "auto", detach: true }, { remote: "auto", slot: ["docker"] }, { remote: " " }, { remote: "auto", result: ["../a"] }, { remote: "auto", result: ["C:/a"] }]) expect(remoteOption(wrong)).toHaveProperty("error");
  });

  it("starts git no more than it must for the tests of this file", ({ skip }) => {
    skip(runs === 0, "no test of a run on a worker ran, so there is no count");
    // Before the one `rev-parse` and the copied repository, this file started git 533 times.
    const starts = readdirSync(traces).length;
    expect(starts).toBeLessThanOrEqual(450);
    // A trace that does not reach git gives no file, and then the count above proves nothing.
    expect(starts).toBeGreaterThan(runs);
  });
});
