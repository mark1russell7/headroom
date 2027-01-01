/** The end of each call through the middleware: the text of its error, its outcome in the telemetry and its folder. */
import { existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { RUN_REPORT_VERSION, type RunReport } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { createProcedure, createRegistry, definePackage, invokePath, jobLeaseOf, type AnyProcedure, type ProcedureRegistry } from "@procedures/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { call } from "./fixtures/host.ts";
import { leaseErrorOf, leaseMiddleware, procedureOfCommand, type LeaseMiddlewareOptions } from "./index.ts";

const RAN: RunReport = { version: RUN_REPORT_VERSION, outcome: "ran", exitCode: 0, lease: "l1", reason: null, kind: "test", rung: "job", runs: 3, predictedMb: 100, predictedLowMb: 70, predictedHighMb: 90, leaseMb: 100, peakMb: 80, waitMs: 5, stop: null };
const NO_START = "and the command did not start";

type Metadata = Readonly<Record<string, unknown>>;
type Work = (metadata: Metadata) => unknown;

const capture = captureTelemetry();
let unregister: () => void = () => undefined;
/** The folder of the report of the last call. */
let folder = "";

beforeAll(() => {
  unregister = capture.register();
});
beforeEach(async () => {
  await capture.reset();
});
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  unregister();
  await capture.shutdown();
});

/** This function writes the report of the call with the changes of `part`. */
function report(metadata: Metadata, part: Partial<RunReport> = {}): string {
  const words: readonly string[] = jobLeaseOf(metadata) ?? [];
  const file = words[words.indexOf("--report") + 1] ?? "";
  folder = dirname(file);
  writeFileSync(file, JSON.stringify({ ...RAN, ...part }));
  return "done";
}

function registryOf(work: Work): ProcedureRegistry {
  const procedure = createProcedure()
    .path(["work", "run"])
    .input(z.object({}))
    .output(z.unknown())
    .meta({ description: "A test procedure", job: { kind: "test" } } as never)
    .handler((async (_input: unknown, context: { readonly metadata: Metadata }) => work(context.metadata)) as never)
    .build() as AnyProcedure;
  return createRegistry(definePackage("work", [procedure]).module);
}

const run = (work: Work, options: LeaseMiddlewareOptions = {}, signal?: AbortSignal) =>
  invokePath(["work", "run"], {}, { registry: registryOf(work), interceptors: [leaseMiddleware({ command: [process.execPath], ...options })], ...(signal === undefined ? {} : { signal }) });

/** This function gives the attributes of the lease spans of the calls: one span for each call. */
const ends = async (): Promise<readonly unknown[]> =>
  (await capture.spans()).filter((span) => span.name === "lease work.run").map((span) => [span.attributes["headroom.lease.outcome"], span.attributes["headroom.lease.id"] ?? null, span.attributes["error.type"] !== undefined]);

describe("the text of a lease error", () => {
  it.each([
    [{ outcome: "refused" }, `headroom refused the job, and its command did not start`],
    [{ outcome: "wait-ended" }, `the wait for the lease ended, ${NO_START}`],
    [{ outcome: "unavailable" }, `no lease is available, ${NO_START}`],
    [{ outcome: "invalid" }, `headroom refused an option of the lease, ${NO_START}`],
    [{ stop: "memory-limit" }, "headroom stopped the job at its memory limit (the peak was 80 MB)"],
    [{ stop: "memory-limit", peakMb: null }, "headroom stopped the job at its memory limit (the peak was unknown MB)"],
    [{ stop: "loan" }, "headroom stopped the job at the end of its loan"],
    [{ stop: "signal" }, "a signal stopped the job before its end, for example at the time limit of the input"],
  ] as const)("tells the procedure and the cause of %j", (part, text) => {
    const error = leaseErrorOf("work.run", { ...RAN, ...part });
    expect(error?.message).toBe(`work.run: ${text}`);
    expect(error?.name).toBe("LeaseError");
    expect(Object.hasOwn(error ?? {}, "cause")).toBe(false);
    if ("outcome" in part) expect(leaseErrorOf("work.run", { ...RAN, ...part, reason: "a person" })?.message).toBe(`work.run: ${text}: a person`);
  });
});

describe("the end of a call", () => {
  it("has the outcome and the lease of its report, and no error for a job that ran", async () => {
    await run((metadata) => report(metadata));
    await run((metadata) => report(metadata, { outcome: "no-lease", lease: null }), { required: false });
    expect(await ends()).toEqual([["ran", "l1", false], ["no-lease", null, false]]);
  });

  it("has an error and the outcome of the report when the lease failed", async () => {
    await expect(run((metadata) => report(metadata, { outcome: "refused", lease: null }))).rejects.toThrow("refused the job");
    expect(await ends()).toEqual([["refused", null, true]]);
  });

  it("is failed when the procedure fails with no report, and not-taken when it gives a result with no report", async () => {
    await expect(run(() => { throw new Error("no folder"); })).rejects.toThrow("no folder");
    await expect(run(() => "done")).rejects.toThrow("work.run: headroom gave no report, so nothing tells that the command started");
    expect(await ends()).toEqual([["failed", null, true], ["not-taken", null, true]]);
  });

  it("is unavailable when the program does not exist, and the text names the program", async () => {
    await expect(run(() => "done", { command: ["no-such-headroom"] })).rejects.toThrow(
      `work.run: this computer cannot start the program no-such-headroom (the option command of the middleware names it), ${NO_START}`,
    );
    vi.stubEnv("PATH", "");
    await expect(run(() => "done", { command: undefined })).rejects.toThrow("cannot start the program headroom (");
    expect(await ends()).toEqual([["unavailable", null, true], ["unavailable", null, true]]);
  });

  it.skipIf(process.platform === "win32")("is unavailable when the folder for the report cannot be made", async () => {
    vi.stubEnv("TMPDIR", "/no-such-folder");
    let started = false;
    const error = await run(() => { started = true; }).then(() => undefined, (reason: unknown) => reason);
    expect(error).toMatchObject({ code: "LEASE_UNAVAILABLE", message: `work.run: the folder for the report of the lease failed, ${NO_START}`, cause: { code: "ENOENT" } });
    expect(started).toBe(false);
  });

  it("is stopped when the caller stops the call, and the text tells a stop from a time limit", async () => {
    const cut = (reason: Error | undefined, work: Work) => {
      const stop = new AbortController();
      return run((metadata) => { stop.abort(reason); return work(metadata); }, {}, stop.signal);
    };
    const signalled: Work = (metadata) => report(metadata, { stop: "signal" });
    await expect(cut(undefined, signalled)).rejects.toThrow("work.run: the caller stopped the call, and headroom stopped the job");
    await expect(cut(new DOMException("late", "TimeoutError"), signalled)).rejects.toThrow("work.run: the time limit of the call passed, and headroom stopped the job");
    await expect(cut(undefined, () => "done")).rejects.toThrow("the caller stopped the call");
    await expect(cut(undefined, () => { throw new Error("cut"); })).rejects.toThrow("cut");
    expect(await ends()).toEqual([["stopped", "l1", true], ["stopped", "l1", true], ["stopped", null, true], ["stopped", null, true]]);
  });

  it("keeps the result of a job that ended with no lease before the stop, and not of a job with no lease that started nothing", async () => {
    const stopped = (part: Partial<RunReport>) => {
      const stop = new AbortController();
      return run((metadata) => { stop.abort(); return report(metadata, part); }, { required: false }, stop.signal);
    };
    expect(await stopped({ outcome: "no-lease", lease: null })).toEqual({ kind: "value", value: "done" });
    await expect(stopped({ outcome: "wait-ended" })).rejects.toThrow("the caller stopped the call");
  });

  it("asks for a lease that is required only when the option tells so, and removes the folder of each call", async () => {
    const words = async (options: LeaseMiddlewareOptions): Promise<readonly string[]> => {
      let found: readonly string[] = [];
      await run((metadata) => { found = jobLeaseOf(metadata) ?? []; return report(metadata); }, options);
      expect(existsSync(folder)).toBe(false);
      return found.slice(-3);
    };
    expect(await words({})).toEqual([expect.stringContaining("report.json"), "--lease-required", "--"]);
    expect(await words({ required: false })).toEqual(["--report", expect.stringContaining("report.json"), "--"]);
  });
});

describe("the end of a stream", () => {
  const streamOf = async (items: (metadata: Metadata) => AsyncGenerator<unknown>): Promise<AsyncGenerator<unknown>> => {
    const output = await run(items);
    if (output.kind !== "stream") throw new Error("the output is no stream");
    return output.items as AsyncGenerator<unknown>;
  };

  it("is the end of its job, its error, or the stop of its reader, and it comes one time", async () => {
    const whole = await streamOf(async function* (metadata) { yield 1; report(metadata); });
    expect(await Array.fromAsync(whole)).toEqual([1]);
    const broken = await streamOf(async function* () { yield 1; throw new Error("broken"); });
    await expect(Array.fromAsync(broken)).rejects.toThrow("broken");
    const left = await streamOf(async function* () { yield 1; yield 2; });
    await left.next();
    await left.return(undefined);
    expect(await ends()).toEqual([["ran", "l1", false], ["failed", null, true], ["stopped", null, false]]);
  });
});

describe("the map of a command", () => {
  it("gives the reason procedure for a procedure with no resource model, and asks a registry that loads late", async () => {
    const plain = createProcedure().path(["vitest", "run"]).input(z.object({})).output(z.unknown()).meta({ description: "A test procedure" }).handler(async () => null).build() as AnyProcedure;
    const heavy = { ...plain, metadata: { ...plain.metadata, job: { kind: "test", inputs: [] } } } as AnyProcedure;
    expect(await procedureOfCommand(["vitest", "run"], { get: () => plain } as never)).toBe("procedure");
    expect(await procedureOfCommand(["vitest", "run"], { get: () => undefined } as never)).toBe("procedure");
    expect(await procedureOfCommand(["vitest", "run"], { get: () => undefined, resolve: async () => heavy } as never)).toMatchObject({ procedure: "vitest.run" });
  });

  it.each(["word", "script", "procedure", "input"] as const)("answers the reason %s through its schema", async (reason) => {
    const argv = { word: ["tsc", "src/a.ts"], script: ["pnpm", "vitest", "run"], procedure: ["vitest", "run"], input: ["docker", "build", "."] }[reason];
    const registry = reason === "procedure" ? createRegistry(definePackage("map", [(await import("./command-map.ts")).commandMapProcedure]).module) : undefined;
    expect(await call("command.map", { argv }, registry === undefined ? {} : { registry })).toEqual({ mapped: null, reason });
  });
});
