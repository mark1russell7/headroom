/**
 * The worker of a pool: it runs a job of another computer on the files of that computer. `headroom worker serve` starts it
 * as a process of its own, beside the daemon. So a job, its files and its clones do not come into the daemon.
 *
 * - The file `worker.json` turns it on. It names the address of the tailnet, the token, the folder and the repositories.
 *   A repository that is not in the list gets a refusal.
 * - The caller opens each connection. The worker holds no credential and no address of a caller.
 * - A job has these steps: `remote.offer` (when can it start, and which commit is there), `remote.open`, `remote.append`
 *   (the pack in chunks), `remote.start`, `remote.read` (the state and the output), `remote.result` and `remote.stop`.
 * - The worker keeps one bare clone for each repository and one pnpm store. A job gets a worktree of the clone, a home
 *   folder and a temp folder of its own. Its environment has only a short list of the variables of the worker.
 * - The job runs under a lease of the daemon of this computer: `headroom run`. So the two queues of the computer are one.
 * - A job ends at its exit, at a stop of the caller, at the run limit, or when the caller reads nothing for `idleMs`. Its
 *   folder then goes away. The clone and the store stay.
 *
 * The jobs of one worker run as one user, so a job can read the files of the other jobs. The boundary is the machine: use a
 * virtual machine that holds no secret.
 */
import { withErrorKind, type CommonErrorKind, type ErrorFault } from "@mark1russell7/otel-ts/error-kind";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { isAbsolute, join } from "node:path";
import { BAD_SETTINGS, COMMAND_FAILED, faultOf, startLoop, type BackgroundLoop, type MachineOffer } from "@headroom/core";
import { isInside } from "@mark1russell7/files";
import { callTrace } from "@mark1russell7/otel-ts/call-trace";
import { median } from "@mark1russell7/rigor-statistics";
import { errorMessage } from "@mark1russell7/text";
import { context, logs, metrics, SeverityNumber, trace, type Counter, type Histogram, type Meter, type Span } from "@opentelemetry/api";
import { z } from "zod";
import type { Connection } from "./client.ts";
import { diskAmounts } from "./job.ts";
import type { FitsAnswer } from "./procedures.ts";
import { gitText, isCommit, KNOWN_COMMITS, newestKnown, PACK_REF_PREFIX, type GitRunner } from "./remote-files.ts";
import { failOutcome, failSpan, SERVICE_NAME } from "./spans.ts";
import { isLocalAddress, isTailnetAddress, TAILNET_TOKEN_MIN, type NetworkInterfaces } from "./tailnet.ts";

/** The span of the preparation of a job: the pack, the clone and the worktree. */
export const REMOTE_PREPARE_SPAN = "remote prepare";
/** The span of the run of a job, from its start to its end. */
export const REMOTE_JOB_SPAN = "remote job";
/** The ended jobs of the worker, with the attribute `headroom.remote.outcome`. */
export const REMOTE_JOBS_METRIC = "headroom.remote.jobs";
/** The jobs that the worker holds at this time. */
export const REMOTE_OPEN_METRIC = "headroom.remote.jobs.open";
/** The time to make the files of a job ready, in seconds. */
export const REMOTE_PREPARE_METRIC = "headroom.remote.prepare.duration";
/** The size of each pack, in bytes. */
export const REMOTE_PACK_METRIC = "headroom.remote.pack.size";
export const REMOTE_OUTCOME_ATTRIBUTE = "headroom.remote.outcome";
export const REMOTE_JOB_ATTRIBUTE = "headroom.remote.job.id";
export const REMOTE_REPOSITORY_ATTRIBUTE = "headroom.remote.repository";
/** The event of the log record at the end of a job. */
export const REMOTE_ENDED_EVENT = "headroom.remote.job_ended";

/** The largest chunk of a pack, of the output or of a result, in bytes. As base64 it stays below the body limit of the face. */
export const CHUNK_BYTES: number = 512 * 1024;
/** The longest wait of one `remote.read` for new output, in ms. */
export const READ_WAIT_MS = 5000;
/** The time with no call of the caller after which the worker stops a job, in ms. */
export const IDLE_MS: number = 5 * 60_000;
/** The time between two looks for idle and late jobs, in ms. */
export const SWEEP_MS = 10_000;
/** The most result files of a job. */
export const RESULTS_MAX = 20;
/** The preparation time of a repository that has no measured job, in ms. */
export const COLD_PREPARE_MS = 60_000;
/** The measured preparations of each repository that give its median. */
const PREPARE_SAMPLES = 10;
/** The newest leases of each clone that keep their commits. The commits of older leases can go at the next collection of git. */
const KEPT_LEASES = 50;
/** The time between two fetches of a clone from its public remote, in ms. */
const FETCH_EVERY_MS = 60_000;
/** The time between the stop signal and the hard stop of a job, in ms. */
const KILL_AFTER_MS = 5000;

const LEASE_REFS = "refs/leases";
const MB = 1024 * 1024;

/** A repository of the worker. */
export interface WorkerRepository {
  /** The id, for example `github.com/owner/name`. */
  readonly id: string;
  /** The `https` URL of a public repository. The worker fetches it with no credential, so a pack has less. */
  readonly fetch?: string | undefined;
}

/** The settings of a worker, from `worker.json`. */
export interface WorkerSettings {
  readonly name: string;
  readonly address: string;
  readonly port: number;
  readonly token: string;
  /** The folder of the clones, the store and the jobs. */
  readonly folder: string;
  readonly zone?: string | undefined;
  /** The facts that a job can need, for example `browser` or `gpu`. */
  readonly has: readonly string[];
  readonly repositories: readonly WorkerRepository[];
  readonly maxJobs: number;
  readonly maxRunMinutes: number;
  readonly maxPackMb: number;
  readonly maxOutputMb: number;
  readonly maxResultMb: number;
}

const word = z.string().trim().min(1).max(100);
const limit = (most: number, usual: number): z.ZodDefault<z.ZodNumber> => z.number().int().min(1).max(most).default(usual);
const repositoryName = z.string().regex(/^github\.com\/[a-z0-9._-]+\/[a-z0-9._-]+$/, "a repository is github.com/<owner>/<name> in lower case");

/** This function tells if a text is an `https` URL with no user name and no password. */
function isPublicUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return url.protocol === "https:" && url.username === "" && url.password === "";
}

const workerSchema = z
  .object({
    name: word,
    address: z.string().refine(isTailnetAddress, "the address is not an address of a tailnet"),
    port: z.number().int().min(1).max(65_535),
    tokenFile: z.string().min(1),
    folder: z.string().refine((path) => isAbsolute(path), "the folder is not an absolute path"),
    zone: word.optional(),
    has: z.array(word).max(20).default([]),
    repositories: z.array(z.object({ id: repositoryName, fetch: z.string().refine(isPublicUrl, "fetch is not an https URL with no credential").optional() }).strict()).min(1),
    maxJobs: limit(64, 2),
    maxRunMinutes: limit(24 * 60, 60),
    maxPackMb: limit(8192, 512),
    maxOutputMb: limit(1024, 32),
    maxResultMb: limit(1024, 64),
  })
  .strict();

/** This function reads the settings of a worker. It throws with the cause when they are bad. */
export function parseWorker(text: string, readText: (path: string) => string = (path) => readFileSync(path, "utf8"), interfaces: () => NetworkInterfaces = networkInterfaces): WorkerSettings {
  const { tokenFile, ...settings } = workerSchema.parse(JSON.parse(text));
  const token = readText(tokenFile).trim();
  if (token.length < TAILNET_TOKEN_MIN) throw withErrorKind(new Error(`the token has fewer than ${TAILNET_TOKEN_MIN} characters`), BAD_SETTINGS);
  if (!isLocalAddress(settings.address, interfaces())) throw withErrorKind(new Error(`no network interface of this computer has the address ${settings.address}`), BAD_SETTINGS);
  return { ...settings, token };
}

const amounts = z.object({ memory: z.number().positive().max(10_000_000).optional(), cpu: z.number().positive().max(10_000).optional() }).strict();
const jobName = z.string().trim().min(1).max(500);
const commitId = z.string().refine(isCommit, "not the full id of a commit");
/** A path below the top folder of the worktree, with `/`. The folder `.git` is not a part of the files. */
const innerPath = z.string().max(1000).refine((path) => !isAbsolute(path) && !path.includes("\\") && !path.includes("\0") && path.split("/").every((part) => part !== ".." && part !== ".git"), "not a path below the top folder");
const jobId = z.uuid();

/** The memory in MB and the processors of a job. */
export interface RemoteAmounts {
  readonly memory?: number | undefined;
  readonly cpu?: number | undefined;
}

/** The input of `remote.offer`. */
export interface OfferInput {
  readonly repository: string;
  readonly known: string[];
  readonly amounts: RemoteAmounts;
  readonly diskMb?: number | undefined;
  readonly job: string;
}

/** The input of `remote.open`. */
export interface OpenInput extends Omit<OfferInput, "known"> {
  readonly commit: string;
  readonly head: string;
  readonly packBytes: number;
  readonly folder: string;
  readonly command: string[];
  readonly results: string[];
  readonly install: boolean;
  readonly limit: boolean;
  readonly waitMs: number;
}

/** The input of `remote.start` and `remote.stop`. */
export interface JobInput {
  readonly id: string;
}

/** The input of `remote.append`. */
export interface AppendInput extends JobInput {
  readonly offset: number;
  readonly data: string;
}

/** The input of `remote.read`. */
export interface ReadInput extends JobInput {
  readonly offset: number;
  readonly waitMs: number;
}

/** The input of `remote.result`. */
export interface ResultInput extends JobInput {
  readonly path: string;
  readonly offset: number;
}

const jobShape = {
  repository: repositoryName.describe("The repository of the job, as github.com/<owner>/<name>"),
  amounts: amounts.describe("The memory in MB and the processors of the job"),
  diskMb: z.number().positive().optional().describe("The space that the job needs on the drive of the worker, in MB"),
  job: jobName.describe("The name of the job. Its past runs on this worker give its expected run time"),
};
export const OfferInput: z.ZodType<OfferInput> = z
  .object({ ...jobShape, known: z.array(commitId).max(KNOWN_COMMITS + 1).describe("The commits of the job and its history, the newest first. The answer names the newest one that the worker has") })
  .strict();
export const OpenInput: z.ZodType<OpenInput> = z
  .object({
    ...jobShape,
    commit: commitId.describe("The commit with the files of the job"),
    head: commitId.describe("The commit that HEAD names in the worktree. The difference to `commit` stays uncommitted"),
    packBytes: z.number().int().min(0).describe("The size of the pack. It is 0 when the worker has the commit"),
    folder: innerPath.describe("The folder of the command in the worktree. An empty text is the top folder"),
    command: z.array(z.string().max(32_000)).min(1).max(1000).describe("The command as an argument array. No shell reads it"),
    results: z.array(innerPath.min(1)).max(RESULTS_MAX).default([]).describe("The files that the caller reads after the end"),
    install: z.boolean().default(true).describe("Install the packages of `pnpm-lock.yaml` before the command"),
    limit: z.boolean().default(false).describe("The job cannot use more than its memory and its processors"),
    waitMs: z.number().int().positive().max(24 * 3_600_000).default(1_800_000).describe("The longest wait for the lease, in ms"),
  })
  .strict();
export const AppendInput: z.ZodType<AppendInput> = z.object({ id: jobId, offset: z.number().int().min(0), data: z.base64().max(Math.ceil(CHUNK_BYTES / 3) * 4) }).strict();
export const JobInput: z.ZodType<JobInput> = z.object({ id: jobId }).strict();
export const ReadInput: z.ZodType<ReadInput> = z.object({ id: jobId, offset: z.number().int().min(0), waitMs: z.number().int().min(0).max(READ_WAIT_MS).default(0) }).strict();
export const ResultInput: z.ZodType<ResultInput> = z.object({ id: jobId, path: innerPath.min(1), offset: z.number().int().min(0) }).strict();

/** The answer of `remote.offer`: the offer of the machine, the newest known commit and the usual preparation time. */
export interface RemoteOffer extends Omit<MachineOffer, "local" | "transferMs"> {
  readonly have: string | null;
  readonly prepareMs: number;
}

/**
 * The end of a job:
 *
 * - `done`: the command ended. `code` is its exit code.
 * - `failed`: the command did not start, because its files did not become ready.
 * - `stopped`: the caller stopped the job.
 * - `late`: the job ran past the run limit of the worker.
 * - `lost`: the caller read nothing for a long time.
 */
export type RemoteOutcome = "done" | "failed" | "stopped" | "late" | "lost";

export interface RemoteEnd {
  readonly outcome: RemoteOutcome;
  readonly code: number | null;
  readonly reason: string | null;
}

/** The kind of the fault of each outcome. A job that ended by itself has none, also with an exit code that is not 0. */
const END_FAULTS: Readonly<Record<RemoteOutcome, CommonErrorKind | ErrorFault | null>> = { done: null, failed: COMMAND_FAILED, stopped: "aborted", late: "timeout", lost: "unavailable" };

/** A named file of a job after its end. `bytes` is null when the file cannot go to the caller, and `reason` tells why. */
export interface RemoteResult {
  readonly path: string;
  readonly bytes: number | null;
  readonly reason: string | null;
}

/** The answer of `remote.read`. */
export interface RemoteRead {
  readonly state: "receiving" | "preparing" | "running" | "ended";
  /** The output from the offset of the call, as base64. */
  readonly data: string;
  /** The offset of the next call. */
  readonly offset: number;
  /** True when the output has no more bytes after `offset` at this time. */
  readonly caughtUp: boolean;
  readonly end: RemoteEnd | null;
  readonly results: readonly RemoteResult[];
}

/** A process of a job. */
export interface JobProcess {
  /** This method stops the process and each process that it started. `hard` gives them no time to end. */
  stop(hard: boolean): void;
}

/** What a starter gets for a job. */
export interface JobStart {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly output: (bytes: Uint8Array) => void;
  /** The end of the process. `code` is null after a signal, and `problem` tells a failed start. */
  readonly ended: (code: number | null, problem: string | null) => void;
}

/** This function starts a job in a process group of its own, so a stop reaches each process of it. */
export function startJob(job: JobStart): JobProcess {
  const [file = "", ...args] = job.command;
  const child = spawn(file, args, { cwd: job.cwd, env: { ...job.env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  child.stdout.on("data", job.output);
  child.stderr.on("data", job.output);
  let told = false;
  const group = child.pid;
  const signal = (name: NodeJS.Signals): void => {
    // After the end, the system can give the id of the group to a new process.
    if (group === undefined || told) return;
    try {
      process.kill(-group, name);
    } catch {
      // The group has no process: the job ended before the stop.
    }
  };
  const tell = (code: number | null, problem: string | null): void => {
    if (told) return;
    // The processes that the job left in its group end with it.
    signal("SIGKILL");
    told = true;
    job.ended(code, problem);
  };
  child.on("error", (error) => tell(null, `the job did not start: ${error.message}`));
  child.on("close", (code) => tell(code, null));
  // A process that left the group can keep the pipes open. The end of the first process is then the end of the job.
  child.on("exit", (code) => setTimeout(() => tell(code, null), 2000).unref());
  return { stop: (hard) => signal(hard ? "SIGKILL" : "SIGTERM") };
}

/** The variables that a job gets from the worker. Each other variable stays out of the job. */
const PASSED = ["PATH", "LANG", "LC_ALL", "TZ", "TERM", "USER", "LOGNAME", "SHELL"] as const;

/** The file that tells the inner process of a job what to do. */
export interface JobFile {
  readonly tree: string;
  readonly folder: string;
  readonly command: readonly string[];
  readonly store: string;
  /** True when the inner process installs the packages of the lockfile first. */
  readonly install: boolean;
  /** The file that the inner process writes when the packages are ready. */
  readonly ready: string;
}

/** The options of `RemoteWorker`. */
export interface RemoteWorkerOptions {
  readonly settings: Omit<WorkerSettings, "address" | "port" | "token">;
  readonly git: GitRunner;
  /** This function gives the daemon of this computer, or null when none runs. */
  readonly broker: () => Pick<Connection, "call"> | null;
  /** This function gives the command that runs a job file under a lease. */
  readonly commandOf: (job: { readonly file: string; readonly input: OpenInput; readonly traceparent: string }) => readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly start?: ((job: JobStart) => JobProcess) | undefined;
  readonly log: (line: string) => void;
  readonly now?: (() => number) | undefined;
  readonly idleMs?: number | undefined;
  readonly meter?: Meter | undefined;
}

interface Job {
  readonly id: string;
  readonly input: OpenInput;
  readonly folder: string;
  readonly tree: string;
  readonly output: string;
  state: RemoteRead["state"];
  received: number;
  outputBytes: number;
  heardAt: number;
  startedAt: number | null;
  end: RemoteEnd | null;
  process: JobProcess | null;
  span: Span | null;
  results: readonly RemoteResult[];
  readonly waiters: Set<() => void>;
}

interface Instruments {
  readonly ended: Counter;
  readonly prepare: Histogram;
  readonly packs: Histogram;
}

/** This class holds the jobs of a worker. */
export class RemoteWorker {
  readonly #options: RemoteWorkerOptions;
  readonly #now: () => number;
  readonly #jobs = new Map<string, Job>();
  /** The last work on each clone. A clone has one writer at a time. */
  readonly #clones = new Map<string, Promise<unknown>>();
  readonly #fetchedAt = new Map<string, number>();
  readonly #prepared = new Map<string, number[]>();
  #instruments: Instruments | null = null;
  #stopGauge = (): void => undefined;
  #sweeps: BackgroundLoop | null = null;

  constructor(options: RemoteWorkerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    // The jobs of an earlier process have no owner. Their folders go away, and the clones forget their worktrees.
    rmSync(this.#path("jobs"), { recursive: true, force: true, maxRetries: 5 });
    for (const folder of ["jobs", "clones", "store"]) mkdirSync(this.#path(folder), { recursive: true });
  }

  #path(...parts: string[]): string {
    return join(this.#options.settings.folder, ...parts);
  }

  #cloneOf(repository: string): string {
    return this.#path("clones", `${repository.replaceAll("/", "+")}.git`);
  }

  /** This function gives the metrics. The first job makes them, because the worker exists before the telemetry of its host. */
  #metrics(): Instruments {
    const meter = this.#options.meter ?? metrics.getMeter(SERVICE_NAME);
    return (this.#instruments ??= {
      ended: meter.createCounter(REMOTE_JOBS_METRIC, { description: "The ended jobs of the worker by outcome", unit: "{job}" }),
      prepare: meter.createHistogram(REMOTE_PREPARE_METRIC, { description: "The time to make the files of a job ready", unit: "s" }),
      packs: meter.createHistogram(REMOTE_PACK_METRIC, { description: "The size of each pack", unit: "By" }),
    });
  }

  /** This function starts the look for idle and late jobs, and the gauge of the open jobs. */
  start(everyMs: number = SWEEP_MS): void {
    const gauge = (this.#options.meter ?? metrics.getMeter(SERVICE_NAME)).createObservableGauge(REMOTE_OPEN_METRIC, { description: "The jobs that the worker holds", unit: "{job}" });
    const observe = (result: { observe(value: number): void }): void => result.observe(this.#jobs.size);
    this.#stopGauge();
    gauge.addCallback(observe);
    this.#stopGauge = () => gauge.removeCallback(observe);
    this.#sweeps ??= startLoop({ name: "remote-sweep", everyMs, onError: (error) => this.#options.log(`The look for idle and late jobs failed: ${errorMessage(error)}`) }, () => this.sweep());
  }

  /** This function stops each job and removes its folder. */
  async close(): Promise<void> {
    this.#sweeps?.stop();
    this.#sweeps = null;
    await Promise.all([...this.#jobs.values()].map((job) => this.#remove(job, { outcome: "stopped", code: null, reason: "the worker stops" })));
    this.#stopGauge();
  }

  /** This function tells when a job can start here, and which of its commits this worker has. It makes no lease. */
  async offer(input: OfferInput): Promise<RemoteOffer> {
    const { settings } = this.#options;
    const base = { machine: settings.name, os: process.platform, ...(settings.zone === undefined ? {} : { zone: settings.zone }), has: settings.has };
    const no = (reason: string): RemoteOffer => ({ ...base, startInMs: null, never: true, reason, have: null, prepareMs: 0 });
    const repository = settings.repositories.find((each) => each.id === input.repository);
    if (repository === undefined) return no(`the worker does not serve ${input.repository}`);
    const broker = this.#options.broker();
    if (broker === null) return no("the daemon of the worker does not run");
    const have = await this.#alone(input.repository, async (clone) => {
      const found = await newestKnown(clone, input.known, this.#options.git);
      if (repository.fetch === undefined || found === input.known[0]) return found;
      await this.#fetch(repository.id, repository.fetch, clone);
      return newestKnown(clone, input.known, this.#options.git);
    });
    const prepareMs = this.#prepareMs(input.repository);
    if (this.#jobs.size >= settings.maxJobs) return { ...base, startInMs: null, reason: `the worker holds ${this.#jobs.size} of ${settings.maxJobs} jobs`, have, prepareMs };
    const wanted = await this.#amounts(broker, input);
    if (typeof wanted === "string") return no(wanted);
    const answer = await broker.call<FitsAnswer>(["resources", "fits"], { amounts: wanted, job: input.job, startIn: true });
    if (answer.state === "cancelled") return no(answer.reason ?? "the job does not fit on the worker");
    return { ...base, startInMs: answer.fits ? 0 : (answer.startInMs ?? null), reason: answer.reason, have, prepareMs };
  }

  /** This function gives the amounts of a job by the ids of the daemon of this computer, or the reason that it cannot. */
  async #amounts(broker: Pick<Connection, "call">, input: OfferInput): Promise<Record<string, number> | string> {
    const wanted: Record<string, number> = { ...(input.amounts.memory === undefined ? {} : { memory: input.amounts.memory }), ...(input.amounts.cpu === undefined ? {} : { cpu: input.amounts.cpu }) };
    if (input.diskMb === undefined) return wanted;
    const status = await broker.call<{ readonly disks?: readonly { readonly mount: string }[] }>(["resources", "status"], {});
    const disk = diskAmounts([`${Math.ceil(input.diskMb)}m`], (status.disks ?? []).map((each) => each.mount), { here: () => realpathSync.native(this.#path()) });
    return typeof disk === "string" ? disk : { ...wanted, ...disk };
  }

  /** This function opens a job. It throws when the worker does not take it. */
  open(input: OpenInput): { readonly id: string } {
    const { settings } = this.#options;
    if (!settings.repositories.some((each) => each.id === input.repository)) throw withErrorKind(new Error(`the worker does not serve ${input.repository}`), "refused");
    if (this.#jobs.size >= settings.maxJobs) throw withErrorKind(new Error(`the worker holds ${this.#jobs.size} of ${settings.maxJobs} jobs`), "busy");
    if (input.packBytes > settings.maxPackMb * MB) throw withErrorKind(new Error(`the pack has ${Math.ceil(input.packBytes / MB)} MB, and the worker takes at most ${settings.maxPackMb} MB`), "invalid");
    const id = randomUUID();
    const folder = this.#path("jobs", id);
    mkdirSync(join(folder, "home"), { recursive: true });
    mkdirSync(join(folder, "tmp"));
    const output = join(folder, "output.log");
    writeFileSync(output, "");
    this.#jobs.set(id, { id, input, folder, tree: join(folder, "tree"), output, state: "receiving", received: 0, outputBytes: 0, heardAt: this.#now(), startedAt: null, end: null, process: null, span: null, results: [], waiters: new Set() });
    return { id };
  }

  /** This function gives an open job, and it marks a call of its caller. */
  #heard(id: string): Job {
    const job = this.#jobs.get(id);
    if (job === undefined) throw withErrorKind(new Error(`the worker has no job ${id}`), "not-found");
    job.heardAt = this.#now();
    return job;
  }

  /** This function adds a chunk to the pack of a job. A chunk that came before changes nothing, so a caller can send it again. */
  append(input: AppendInput): { readonly offset: number } {
    const job = this.#heard(input.id);
    if (job.state !== "receiving") throw withErrorKind(new Error("the job has its files"), "conflict");
    const bytes = Buffer.from(input.data, "base64");
    if (input.offset + bytes.length <= job.received) return { offset: job.received };
    if (input.offset !== job.received) throw withErrorKind(new Error(`the next chunk starts at ${job.received}, not at ${input.offset}`), "conflict");
    if (job.received + bytes.length > job.input.packBytes) throw withErrorKind(new Error("the pack is larger than its stated size"), "invalid");
    appendFileSync(join(job.folder, "pack.bundle"), bytes);
    job.received += bytes.length;
    return { offset: job.received };
  }

  /** This function starts the preparation and the run of a job. It returns before they end. */
  begin(id: string): { readonly state: RemoteRead["state"] } {
    const job = this.#heard(id);
    if (job.state !== "receiving") return { state: job.state };
    if (job.received !== job.input.packBytes) throw withErrorKind(new Error(`the pack has ${job.received} of ${job.input.packBytes} bytes`), "invalid");
    job.state = "preparing";
    void this.#run(job);
    return { state: job.state };
  }

  /** This function gives the output of a job from an offset, with its state. It waits for new output at most `waitMs`. */
  async read(input: ReadInput): Promise<RemoteRead> {
    const job = this.#heard(input.id);
    if (input.waitMs > 0 && job.state !== "ended" && input.offset >= job.outputBytes) await this.#change(job, input.waitMs);
    // The state comes before the bytes, so an ended job with `caughtUp` has no later output.
    const { state } = job;
    const bytes = readPart(job.output, input.offset);
    const offset = input.offset + bytes.length;
    return { state, data: bytes.toString("base64"), offset, caughtUp: offset >= job.outputBytes, end: job.end, results: job.results };
  }

  /** This function gives a part of a named file of an ended job. */
  result(input: ResultInput): { readonly data: string; readonly offset: number } {
    const job = this.#heard(input.id);
    const found = job.results.find((each) => each.path === input.path);
    if (found === undefined || found.bytes === null) throw withErrorKind(new Error(`the job has no result ${input.path}`), "not-found");
    const bytes = readPart(realpathSync.native(join(job.tree, input.path)), input.offset, found.bytes);
    return { data: bytes.toString("base64"), offset: input.offset + bytes.length };
  }

  /** This function stops a job and removes its folder. The caller also uses it after it read the results. */
  async stop(id: string): Promise<{ readonly end: RemoteEnd }> {
    const job = this.#heard(id);
    return { end: await this.#remove(job, { outcome: "stopped", code: null, reason: "the caller stopped the job" }) };
  }

  /** This function stops the jobs past the run limit, and it removes the jobs whose caller is gone. */
  async sweep(): Promise<void> {
    const now = this.#now();
    for (const job of [...this.#jobs.values()]) {
      if (now - job.heardAt > (this.#options.idleMs ?? IDLE_MS)) await this.#remove(job, { outcome: "lost", code: null, reason: "the caller read nothing for a long time" });
      else if (job.startedAt !== null && job.state === "running" && now - job.startedAt > this.#options.settings.maxRunMinutes * 60_000) this.#end(job, { outcome: "late", code: null, reason: `the job ran longer than ${this.#options.settings.maxRunMinutes} minutes` });
    }
  }

  /** This function waits for a change of a job, at most `limitMs`. */
  #change(job: Job, limitMs: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        job.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, limitMs);
      job.waiters.add(done);
    });
  }

  #wake(job: Job): void {
    for (const waiter of [...job.waiters]) waiter();
  }

  /** This function runs work on a clone after the work before it. It makes the clone when none exists. */
  #alone<T>(repository: string, work: (clone: string) => Promise<T>): Promise<T> {
    const before = this.#clones.get(repository) ?? Promise.resolve();
    const next = before.then(async () => {
      const clone = this.#cloneOf(repository);
      if (!existsSync(join(clone, "HEAD"))) {
        mkdirSync(clone, { recursive: true });
        await gitText(this.#options.git, clone, ["init", "-q", "--bare"]);
      }
      return work(clone);
    });
    this.#clones.set(repository, next.catch(() => undefined));
    return next;
  }

  /** This function fetches the branches of a public repository. A failure is not an error: the pack then has more commits. */
  async #fetch(repository: string, url: string, clone: string): Promise<void> {
    const now = this.#now();
    if (now - (this.#fetchedAt.get(repository) ?? Number.NEGATIVE_INFINITY) < FETCH_EVERY_MS) return;
    this.#fetchedAt.set(repository, now);
    // No helper gives a credential, and git asks for none.
    await gitText(this.#options.git, clone, ["-c", "credential.helper=", "fetch", "-q", "--no-tags", "--prune", url, "+refs/heads/*:refs/remotes/origin/*"], { GIT_TERMINAL_PROMPT: "0" }).catch((error: unknown) => this.#options.log(`The fetch of ${repository} failed: ${errorMessage(error)}`));
  }

  /** This function gives the median of the last preparations of a repository, in ms. */
  #prepareMs(repository: string): number {
    const samples = this.#prepared.get(repository) ?? [];
    return samples.length === 0 ? COLD_PREPARE_MS : median(samples);
  }

  #samplePrepare(repository: string, ms: number): void {
    this.#prepared.set(repository, [...(this.#prepared.get(repository) ?? []), ms].slice(-PREPARE_SAMPLES));
  }

  /** This function prepares the files of a job and starts its command. It does not reject. */
  async #run(job: Job): Promise<void> {
    const attributes = { [REMOTE_JOB_ATTRIBUTE]: job.id, [REMOTE_REPOSITORY_ATTRIBUTE]: job.input.repository };
    const tracer = trace.getTracer(SERVICE_NAME);
    job.span = tracer.startSpan(REMOTE_JOB_SPAN, { attributes });
    const within = trace.setSpan(context.active(), job.span);
    await context.with(within, async () => {
      const from = this.#now();
      const prepare = tracer.startSpan(REMOTE_PREPARE_SPAN, { attributes: { ...attributes, "headroom.remote.pack.size": job.input.packBytes } });
      try {
        this.#metrics().packs.record(job.input.packBytes);
        await this.#alone(job.input.repository, (clone) => this.#checkout(job, clone));
      } catch (error) {
        failSpan(prepare, error);
        prepare.end();
        this.#end(job, { outcome: "failed", code: null, reason: `the files did not become ready: ${errorMessage(error)}` }, faultOf(error));
        return;
      }
      prepare.end();
      // A stop can come during the preparation.
      if (job.end !== null) return;
      const filesMs = this.#now() - from;
      const file = join(job.folder, "job.json");
      const ready = join(job.folder, "ready.json");
      writeFileSync(file, JSON.stringify({ tree: job.tree, folder: job.input.folder, command: job.input.command, store: this.#path("store"), install: job.input.install, ready } satisfies JobFile));
      const { traceparent } = callTrace({ from: within });
      const own = this.#options.env ?? process.env;
      const passed = Object.fromEntries(PASSED.flatMap((name) => (own[name] === undefined ? [] : [[name, own[name]]])));
      job.state = "running";
      job.startedAt = this.#now();
      job.process = (this.#options.start ?? startJob)({
        command: this.#options.commandOf({ file, input: job.input, traceparent }),
        cwd: job.folder,
        env: { ...passed, HOME: join(job.folder, "home"), TMPDIR: join(job.folder, "tmp"), TRACEPARENT: traceparent, ...(own["HEADROOM_HOME"] === undefined ? {} : { HEADROOM_HOME: own["HEADROOM_HOME"] }) },
        output: (bytes) => this.#write(job, bytes),
        ended: (code, problem) => {
          const installMs = readInstallMs(ready);
          if (installMs !== null) {
            this.#metrics().prepare.record((filesMs + installMs) / 1000);
            this.#samplePrepare(job.input.repository, filesMs + installMs);
          }
          if (problem !== null) this.#end(job, { outcome: "failed", code: null, reason: problem });
          // With no mark, the command did not start: the lease did not come, or the packages did not install.
          else if (installMs === null) this.#end(job, { outcome: "failed", code, reason: "the command did not start: the output tells the cause" });
          else this.#end(job, { outcome: "done", code: code ?? 1, reason: null });
        },
      });
      this.#wake(job);
    });
  }

  /** This function takes the pack into the clone and makes the worktree of the job. */
  async #checkout(job: Job, clone: string): Promise<void> {
    const { git } = this.#options;
    const { commit, head, packBytes } = job.input;
    const pack = join(job.folder, "pack.bundle");
    if (packBytes > 0) await gitText(git, clone, ["fetch", "-q", "--no-tags", pack, `+${PACK_REF_PREFIX}/*:${LEASE_REFS}/${job.id}/*`]);
    rmSync(pack, { force: true });
    // The ref keeps the commit for the next job, so that job sends only its new commits.
    await gitText(git, clone, ["update-ref", `${LEASE_REFS}/${job.id}/head`, commit]);
    await gitText(git, clone, ["worktree", "prune"]);
    await gitText(git, clone, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", "--detach", job.tree, commit]);
    if (head !== commit) await gitText(git, job.tree, ["reset", "-q", "--mixed", head]);
    const refs = (await gitText(git, clone, ["for-each-ref", "--format=%(refname)", LEASE_REFS])).split("\n").filter((ref) => ref !== "");
    this.#leases(job.input.repository, job.id);
    const kept = new Set(this.#leases(job.input.repository));
    for (const ref of refs) if (kept.size >= KEPT_LEASES && !kept.has(ref.split("/")[2] ?? "")) await git.git(["-C", clone, "update-ref", "-d", ref]);
  }

  readonly #leaseIds = new Map<string, string[]>();
  /** This function gives the newest leases of a repository, and it adds one. */
  #leases(repository: string, id?: string): readonly string[] {
    const ids = [...(this.#leaseIds.get(repository) ?? []), ...(id === undefined ? [] : [id])].slice(-KEPT_LEASES);
    this.#leaseIds.set(repository, ids);
    return ids;
  }

  /** This function adds output to the file of a job. Past the limit, the output stops and one line tells it. */
  #write(job: Job, bytes: Uint8Array): void {
    const most = this.#options.settings.maxOutputMb * MB;
    if (job.end !== null || job.outputBytes >= most) return;
    const room = most - job.outputBytes;
    const part = bytes.length <= room ? bytes : Buffer.concat([bytes.subarray(0, room), Buffer.from(`\nheadroom: the output is longer than ${this.#options.settings.maxOutputMb} MB, so the rest is not here.\n`)]);
    appendFileSync(job.output, part);
    job.outputBytes += part.length;
    this.#wake(job);
  }

  /** This function ends a job one time: it stops the processes and gives the span, the count and the log record. `fault` is the kind of the error that ended the job. */
  #end(job: Job, end: RemoteEnd, fault?: ErrorFault): RemoteEnd {
    if (job.end !== null) return job.end;
    job.end = end;
    const { process: running } = job;
    if (running !== null && end.outcome !== "done") {
      running.stop(false);
      setTimeout(() => running.stop(true), KILL_AFTER_MS).unref();
    }
    if (end.outcome === "done") job.results = job.input.results.map((path) => this.#resultOf(job, path));
    job.state = "ended";
    const usual = END_FAULTS[end.outcome];
    const good = usual === null;
    this.#metrics().ended.add(1, { [REMOTE_OUTCOME_ATTRIBUTE]: end.outcome });
    const body = `The remote job ${job.id} ended: ${end.outcome}${end.code === null ? "" : `, exit ${end.code}`}${end.reason === null ? "" : `, ${end.reason}`}.`;
    const span = job.span;
    span?.setAttributes({ [REMOTE_OUTCOME_ATTRIBUTE]: end.outcome, ...(end.code === null ? {} : { "process.exit.code": end.code }) });
    if (span !== null && usual !== null) failOutcome(span, fault ?? usual, end.reason ?? end.outcome);
    context.with(span === null ? context.active() : trace.setSpan(context.active(), span), () =>
      logs.getLogger(SERVICE_NAME).emit({ eventName: REMOTE_ENDED_EVENT, severityNumber: good ? SeverityNumber.INFO : SeverityNumber.WARN, severityText: good ? "INFO" : "WARN", body, attributes: { [REMOTE_JOB_ATTRIBUTE]: job.id, [REMOTE_OUTCOME_ATTRIBUTE]: end.outcome } }),
    );
    span?.end();
    this.#options.log(body);
    this.#wake(job);
    return end;
  }

  /** This function reads a named file of a job. The file must be a real file in the worktree, also after each link. */
  #resultOf(job: Job, path: string): RemoteResult {
    try {
      const file = realpathSync.native(join(job.tree, path));
      if (!isInside(realpathSync.native(job.tree), file)) return { path, bytes: null, reason: "it is a link out of the folder of the job" };
      const stats = statSync(file);
      if (!stats.isFile()) return { path, bytes: null, reason: "it is not a file" };
      if (stats.size > this.#options.settings.maxResultMb * MB) return { path, bytes: null, reason: `it is larger than ${this.#options.settings.maxResultMb} MB` };
      return { path, bytes: stats.size, reason: null };
    } catch {
      return { path, bytes: null, reason: "the job did not write it" };
    }
  }

  /** This function ends a job when it runs, and removes its folder. The worktree of the clone goes with it. */
  async #remove(job: Job, end: RemoteEnd): Promise<RemoteEnd> {
    this.#jobs.delete(job.id);
    const last = this.#end(job, end);
    // A process that did not end yet can write a file again, so the folder goes after the kill.
    job.process?.stop(true);
    await this.#alone(job.input.repository, async (clone) => {
      rmSync(job.folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await this.#options.git.git(["-C", clone, "worktree", "prune"]);
    }).catch((error: unknown) => this.#options.log(`The folder of the remote job ${job.id} could not go: ${errorMessage(error)}`));
    return last;
  }
}

/** This function reads at most `CHUNK_BYTES` of a file from an offset, and not past `end`. */
function readPart(path: string, offset: number, end: number = Number.POSITIVE_INFINITY): Buffer {
  const buffer = Buffer.alloc(Math.max(0, Math.min(CHUNK_BYTES, end - offset)));
  const file = openSync(path, "r");
  try {
    return buffer.subarray(0, readSync(file, buffer, 0, buffer.length, offset));
  } finally {
    closeSync(file);
  }
}

/** This function reads the time of the install from the mark of the inner process, or gives null with no mark. */
function readInstallMs(path: string): number | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    const ms = typeof value === "object" && value !== null ? (value as { installMs?: unknown }).installMs : undefined;
    return typeof ms === "number" && ms >= 0 ? ms : null;
  } catch {
    return null;
  }
}
