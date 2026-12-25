/**
 * A run of the pool: `headroom run --remote auto -- <command>`. The caller is the broker of its own job.
 *
 * 1. When the job starts on this computer at once, it runs here, and no worker hears of it.
 * 2. Else each worker of `workers.json` gives an offer: when can the job start there, and which commit does the worker have.
 *    The time of the transfer comes from the size of the pack and the speed of the link.
 * 3. The computer with the earliest start takes the job (`placeLease`). A worker that gives no answer takes no part.
 * 4. The pack goes to the worker, the output comes back while the job runs, and the named files come at the end.
 *
 * With `auto`, each cause that keeps the files here also keeps the job here. With the name of a worker, the job does not
 * run here: it ends with `NOT_STARTED`.
 */
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { BAD_ANSWER, BAD_SETTINGS, placeLease, type MachineOffer, type Place } from "@headroom/core";
import { retry } from "@mark1russell7/service";
import { errorMessage } from "@mark1russell7/text";
import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import { z } from "zod";
import { callWithin, isSilence } from "./call-limit.ts";
import { NOT_STARTED } from "./cancel-cli.ts";
import { connectTo, type Connection } from "./client.ts";
import type { FitsAnswer } from "./procedures.ts";
import { FilesRefused, packEstimate, readSource, writePack, type GitRunner, type JobSource } from "./remote-files.ts";
import { CHUNK_BYTES, READ_WAIT_MS, type RemoteEnd, type RemoteOffer, type RemoteRead } from "./remote-worker.ts";
import { isTailnetUrl } from "./room-link.ts";
import type { RemoteOption } from "./run-options.ts";
import { SERVICE_NAME } from "./spans.ts";
import { TAILNET_TOKEN_MIN } from "./tailnet.ts";

/** The span of the choice of the computer, with the attributes of the result. */
export const REMOTE_PLACE_SPAN = "remote place";
/** The span of a run on a worker, from the pack to the last file. */
export const REMOTE_RUN_SPAN = "remote run";
export const REMOTE_WORKER_ATTRIBUTE = "headroom.remote.worker";

/** The time limit of an offer. A worker that needs more time takes no part. */
export const OFFER_LIMIT_MS = 5000;
/** The time limit of each other call. */
const CALL_LIMIT_MS = 30_000;
/** The time in which the caller tries a call again, when the worker gives no answer. */
export const LOST_MS = 120_000;
/** The longest wait before a call goes to the worker again. */
const AGAIN_MS = 1000;
/** The event of the run span for each lost answer, with the name of the call. */
export const REMOTE_LOST_EVENT = "headroom.remote.answer_lost";
/** The speed of the link to a worker with no `mbps`, in Mbit/s. */
export const LINK_MBPS = 100;
/** The exit code of a job whose end the caller does not know. */
const UNKNOWN_END = 1;

/** A worker that this computer can use. */
export interface WorkerEntry {
  readonly name: string;
  readonly connection: Pick<Connection, "call">;
  readonly mbps: number;
}

/** The pool of this computer, from `workers.json`. */
export interface Pool {
  readonly workers: readonly WorkerEntry[];
  /** The zone and the facts of this computer. */
  readonly local: { readonly zone?: string | undefined; readonly has: readonly string[] };
}

const word = z.string().trim().min(1).max(100);
const workersSchema = z
  .object({
    workers: z.array(z.object({ name: word.refine((name) => name !== "auto", "auto is not a name"), endpoint: z.string().refine(isTailnetUrl, "the endpoint is not an http URL with an address of a tailnet"), tokenFile: z.string().min(1), mbps: z.number().positive().default(LINK_MBPS) }).strict()).min(1),
    local: z.object({ zone: word.optional(), has: z.array(word).default([]) }).strict().default({ has: [] }),
  })
  .strict();

/** This function reads the text of `workers.json`. It throws with the cause when the settings are bad. */
export function parseWorkers(text: string, readText: (path: string) => string = (path) => readFileSync(path, "utf8")): Pool {
  const { workers, local } = workersSchema.parse(JSON.parse(text));
  if (new Set(workers.map((each) => each.name)).size !== workers.length) throw withErrorKind(new Error("two workers have the same name"), BAD_SETTINGS);
  return {
    local,
    workers: workers.map(({ name, endpoint, tokenFile, mbps }) => {
      const token = readText(tokenFile).trim();
      if (token.length < TAILNET_TOKEN_MIN) throw withErrorKind(new Error(`the token of ${name} has fewer than ${TAILNET_TOKEN_MIN} characters`), BAD_SETTINGS);
      return { name, mbps, connection: connectTo({ pid: 0, endpoint, token, startedAt: "" }) };
    }),
  };
}

/** This function reads `workers.json`. It gives an error with the cause when no pool is usable. It does not throw. */
export function loadPool(path: string, readText: (path: string) => string = (file) => readFileSync(file, "utf8")): Pool | Error {
  try {
    return parseWorkers(readText(path), readText);
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") return withErrorKind(new Error(`the file ${basename(path)} or a token file of it does not exist`), BAD_SETTINGS);
    return withErrorKind(new Error(`${basename(path)} is not usable: ${errorMessage(error)}`), BAD_SETTINGS);
  }
}

/** The job of a remote run. */
export interface RemoteJob {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly job: string;
  /** The amounts of the job by resource. Another resource than memory, processors and disk keeps the job on this computer. */
  readonly amounts: Readonly<Record<string, number>>;
  readonly holder: string;
  readonly limit: boolean;
  readonly waitMs: number;
}

/** The inputs of `runRemote`. */
export interface RemoteRunOptions {
  readonly option: RemoteOption;
  readonly job: RemoteJob;
  readonly pool: Pool | Error;
  /** The daemon of this computer. */
  readonly daemon: Pick<Connection, "call">;
  readonly git: GitRunner;
  /** This function gets the output of the job. */
  readonly output: (bytes: Uint8Array) => void;
  /** This function gets each line of headroom itself. */
  readonly say: (line: string) => void;
  /** The signal that stops the job, for example at Ctrl-C. */
  readonly stop?: AbortSignal | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly lostMs?: number | undefined;
  readonly offerMs?: number | undefined;
}

/** The disk amount of a job in MB. */
function diskMbOf(amounts: Readonly<Record<string, number>>): number {
  return Object.entries(amounts).reduce((sum, [id, amount]) => (id.startsWith("disk:") ? sum + amount : sum), 0);
}

/** This function runs `work` in a span. An error sets the state of the span. */
async function inSpan<T>(name: string, work: (span: Span) => Promise<T>): Promise<T> {
  return trace.getTracer(SERVICE_NAME).startActiveSpan(name, async (span) => {
    try {
      return await work(span);
    } catch (error) {
      span.recordException(error instanceof Error ? error : String(error));
      span.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage(error) });
      throw error;
    } finally {
      span.end();
    }
  });
}

/** The choice of the computer, with what a remote run needs next. */
interface Choice {
  readonly place: Place;
  readonly source: JobSource | null;
  readonly have: string | null;
  readonly worker: WorkerEntry | null;
}

/** This function asks each worker for an offer and chooses the computer. It throws `FilesRefused` when the files cannot leave. */
async function choose(options: RemoteRunOptions, pool: Pool): Promise<Choice> {
  const { option, job, daemon, git } = options;
  const { needs, worker: named } = option;
  const local: MachineOffer[] = [];
  if (named === null) {
    const answer = await daemon.call<FitsAnswer>(["resources", "fits"], { amounts: job.amounts, job: job.job, holder: job.holder, startIn: true });
    const never = answer.state === "cancelled";
    local.push({ machine: "this computer", local: true, os: options.platform ?? process.platform, ...(pool.local.zone === undefined ? {} : { zone: pool.local.zone }), has: pool.local.has, startInMs: answer.fits ? 0 : never ? null : (answer.startInMs ?? null), ...(never ? { never } : {}), ...(answer.reason === null ? {} : { reason: answer.reason }), transferMs: 0 });
    const place = placeLease(needs, local);
    if (place.local && answer.fits) return { place, source: null, have: null, worker: null };
  }
  const workers = named === null ? pool.workers : pool.workers.filter((each) => each.name === named);
  if (named !== null && workers.length === 0) throw new FilesRefused(`workers.json has no worker ${named}`);
  const source = await readSource(job.cwd, git);
  const { memory, cpu } = job.amounts;
  const diskMb = diskMbOf(job.amounts);
  const input = { repository: source.repository, known: source.known, amounts: { ...(memory === undefined || memory === 0 ? {} : { memory }), ...(cpu === undefined ? {} : { cpu }) }, ...(diskMb === 0 ? {} : { diskMb }), job: job.job };
  const answers = await Promise.all(
    workers.map(async (worker) => {
      try {
        const offer = await callWithin<RemoteOffer>(worker.connection, ["remote", "offer"], input, options.offerMs ?? OFFER_LIMIT_MS);
        const bytes = offer.never === true ? 0 : await packEstimate(source, offer.have, git);
        return { worker, have: offer.have, offer: { ...offer, machine: worker.name, local: false, transferMs: offer.prepareMs + (bytes * 8) / (worker.mbps * 1000) } satisfies MachineOffer };
      } catch (error) {
        return { worker, have: null, offer: { machine: worker.name, local: false, os: needs.os ?? "", startInMs: null, never: true, reason: isSilence(error) ? "the worker gives no answer" : errorMessage(error), transferMs: 0 } satisfies MachineOffer };
      }
    }),
  );
  const place = placeLease(needs, [...local, ...answers.map((each) => each.offer)]);
  const chosen = answers.find((each) => !place.local && each.worker.name === place.machine);
  return { place, source, have: chosen?.have ?? null, worker: chosen?.worker ?? null };
}

/**
 * This function runs a job on the pool. It gives the exit code of the job, or `null` when the job must run on this computer.
 * It does not throw.
 */
export async function runRemote(options: RemoteRunOptions): Promise<number | null> {
  const { option, job, pool, say } = options;
  /** This function ends a run with no worker: `auto` stays here, and a named worker stops the run. */
  const stay = (reason: string): number | null => {
    if (option.worker === null) return (say(`headroom: ${job.job} runs on this computer: ${reason}.`), null);
    return (say(`headroom: ${job.job} did not start on ${option.worker}: ${reason}.`), NOT_STARTED);
  };
  if (pool instanceof Error) return stay(pool.message);
  const slot = Object.keys(job.amounts).find((id) => id !== "memory" && id !== "cpu" && !id.startsWith("disk:"));
  if (slot !== undefined) return stay(`the slot ${slot} is only for the jobs of this computer`);
  let choice: Choice;
  try {
    choice = await inSpan(REMOTE_PLACE_SPAN, async (span) => {
      const found = await choose(options, pool);
      span.setAttributes({ [REMOTE_WORKER_ATTRIBUTE]: found.place.machine ?? "none", "headroom.remote.local": found.place.local });
      return found;
    });
  } catch (error) {
    return stay(errorMessage(error));
  }
  const { place, source, worker } = choice;
  if (worker === null || source === null) {
    if (place.local) return (say(`headroom: ${job.job} runs on this computer: ${place.why}.`), null);
    // No computer of the pool can take the job. This computer can refuse it too, for example with another zone.
    say(`headroom: ${job.job} did not start: ${place.why} (${place.rows.map((row) => `${row.machine}: ${row.refused ?? "no reason"}`).join("; ")}).`);
    return NOT_STARTED;
  }
  say(`headroom: ${job.job} runs on ${worker.name}: ${place.why}.`);
  try {
    return await inSpan(REMOTE_RUN_SPAN, async (span) => {
      span.setAttributes({ [REMOTE_WORKER_ATTRIBUTE]: worker.name, "headroom.remote.repository": source.repository });
      const code = await runOn(options, worker, source, choice.have);
      if (code !== null) span.setAttribute("process.exit.code", code);
      return code ?? stay("the worker did not take the job");
    });
  } catch (error) {
    say(`headroom: the end of ${job.job} on ${worker.name} is not known: ${errorMessage(error)}`);
    return UNKNOWN_END;
  }
}

/** This function calls a worker, and it tries again while the worker gives no answer. Each call of a job can come two times. */
async function patient<T>(options: RemoteRunOptions, worker: WorkerEntry, name: string, input: unknown): Promise<T> {
  const lostMs = options.lostMs ?? LOST_MS;
  // The time starts at the first lost answer. A read waits seconds for new output, so its own time does not count.
  let until: number | undefined;
  return retry(() => callWithin<T>(worker.connection, ["remote", name], input, CALL_LIMIT_MS), {
    // The time ends the tries, not their count.
    tries: Number.MAX_SAFE_INTEGER,
    base: Math.min(AGAIN_MS, lostMs / 10),
    factor: 1,
    // A stop does not cut the wait: one more call can still get its answer, and then the run ends as a stop.
    retryable: (error) => {
      if (!isSilence(error) || options.stop?.aborted === true) return false;
      trace.getActiveSpan()?.addEvent(REMOTE_LOST_EVENT, { "rpc.method": name });
      until ??= Date.now() + lostMs;
      return Date.now() < until;
    },
  });
}

/** This function gives the value of a call, or `null` as soon as the caller stops. A read waits seconds for new output. */
async function untilStop<T>(stop: AbortSignal | undefined, call: Promise<T>): Promise<T | null> {
  if (stop === undefined) return call;
  if (stop.aborted) return null;
  let onStop = (): void => undefined;
  const stopped = new Promise<null>((resolve) => (onStop = () => resolve(null)));
  stop.addEventListener("abort", onStop, { once: true });
  try {
    return await Promise.race([call, stopped]);
  } finally {
    stop.removeEventListener("abort", onStop);
    // The call can fail after the stop, and nobody waits for it then.
    call.catch(() => undefined);
  }
}

/** This function runs the job on a worker. It gives `null` when the worker does not take the job. */
async function runOn(options: RemoteRunOptions, worker: WorkerEntry, source: JobSource, have: string | null): Promise<number | null> {
  const { job, option, say } = options;
  const folder = mkdtempSync(join(tmpdir(), "headroom-pack-"));
  let id: string | null = null;
  try {
    const pack = await writePack(source, have, folder, options.git);
    const { memory, cpu } = job.amounts;
    const diskMb = diskMbOf(job.amounts);
    const inTree = (path: string): string => (source.folder === "" ? path : `${source.folder}/${path}`);
    try {
      const opened = await callWithin<{ readonly id: string }>(
        worker.connection,
        ["remote", "open"],
        {
          repository: source.repository,
          commit: source.commit,
          head: source.head,
          packBytes: pack.bytes,
          folder: source.folder,
          command: job.command,
          results: option.results.map(inTree),
          install: option.install,
          limit: job.limit,
          waitMs: job.waitMs,
          job: job.job,
          amounts: { ...(memory === undefined || memory === 0 ? {} : { memory }), ...(cpu === undefined ? {} : { cpu }) },
          ...(diskMb === 0 ? {} : { diskMb }),
        },
        CALL_LIMIT_MS,
      );
      id = opened.id;
    } catch (error) {
      say(`headroom: ${worker.name} did not take ${job.job}: ${errorMessage(error)}`);
      return null;
    }
    if (pack.file !== null) await sendPack(options, worker, id, pack.file);
    if (options.stop?.aborted !== true) await patient(options, worker, "start", { id });
    let offset = 0;
    for (;;) {
      const read = options.stop?.aborted === true ? null : await untilStop(options.stop, patient<RemoteRead>(options, worker, "read", { id, offset, waitMs: READ_WAIT_MS }));
      if (read === null) {
        say(`headroom: ${job.job} stops on ${worker.name}.`);
        return 130;
      }
      if (read.data !== "") options.output(Buffer.from(read.data, "base64"));
      offset = read.offset;
      if (read.end === null || !read.caughtUp) continue;
      for (const result of read.results) {
        const own = result.path.slice(source.folder === "" ? 0 : source.folder.length + 1);
        if (result.bytes === null) say(`headroom: no result ${own}: ${result.reason ?? "no reason"}.`);
        else await takeResult(options, worker, { id, path: result.path, bytes: result.bytes }, join(job.cwd, own));
      }
      return codeOf(read.end, say, worker.name, job.job);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    // The worker also removes the job of a caller that is gone, so a failure here is not an error of the run.
    if (id !== null) await callWithin(worker.connection, ["remote", "stop"], { id }, CALL_LIMIT_MS).catch(() => undefined);
  }
}

/** This function gives the exit code of an ended job, and it tells each end that is not the end of the command. */
function codeOf(end: RemoteEnd, say: (line: string) => void, worker: string, job: string): number {
  if (end.outcome === "done") return end.code ?? UNKNOWN_END;
  say(`headroom: ${job} on ${worker}: ${end.reason ?? end.outcome}.`);
  return end.outcome === "failed" ? (end.code ?? NOT_STARTED) : UNKNOWN_END;
}

/** This function sends a pack in chunks. */
async function sendPack(options: RemoteRunOptions, worker: WorkerEntry, id: string, path: string): Promise<void> {
  const buffer = Buffer.alloc(CHUNK_BYTES);
  const file = openSync(path, "r");
  try {
    for (let offset = 0; ; ) {
      if (options.stop?.aborted === true) return;
      const size = readSync(file, buffer, 0, buffer.length, offset);
      if (size === 0) return;
      await patient(options, worker, "append", { id, offset, data: buffer.toString("base64", 0, size) });
      offset += size;
    }
  } finally {
    closeSync(file);
  }
}

/** This function takes a result file. The file gets its name only when it is complete. */
async function takeResult(options: RemoteRunOptions, worker: WorkerEntry, result: { readonly id: string; readonly path: string; readonly bytes: number }, path: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  const part = `${path}.${result.id}.part`;
  try {
    writeFileSync(part, "");
    for (let offset = 0; offset < result.bytes; ) {
      const answer = await patient<{ readonly data: string; readonly offset: number }>(options, worker, "result", { id: result.id, path: result.path, offset });
      if (answer.offset <= offset) throw withErrorKind(new Error(`the result ${result.path} ended too early`), BAD_ANSWER);
      appendFileSync(part, Buffer.from(answer.data, "base64"));
      offset = answer.offset;
    }
    renameSync(part, path);
  } finally {
    rmSync(part, { force: true });
  }
}
