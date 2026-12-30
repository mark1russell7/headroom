import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RUN_REPORT_VERSION, type RunReport } from "@headroom/core";
import { errorKind } from "@mark1russell7/otel-ts/error-kind";
import { createProcedure, createRegistry, definePackage, invokePath, jobLeaseOf, type AnyProcedure, type ProcedureRegistry } from "@procedures/client";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { LEASE_ERROR_CODES, LeaseError, leaseErrorOf, leaseMiddleware, type LeaseMiddlewareOptions } from "./index.ts";
import { playwrightArgs } from "./playwright.ts";
import { programFiles } from "./program.ts";
import { projectCli } from "./project-cli.ts";
import { tscArgs } from "./tsc.ts";

const RAN: RunReport = { version: RUN_REPORT_VERSION, outcome: "ran", exitCode: 0, lease: "l1", reason: null, kind: "test", rung: "job", runs: 3, predictedMb: 100, predictedLowMb: 70, predictedHighMb: 90, leaseMb: 100, peakMb: 80, waitMs: 5, stop: null };

/** The report file of the lease in the metadata. */
const reportOf = (metadata: Readonly<Record<string, unknown>>): string => {
  const words: readonly string[] = jobLeaseOf(metadata) ?? [];
  return words[words.indexOf("--report") + 1] ?? "";
};

type Work = (context: { readonly metadata: Record<string, unknown> }) => unknown;

const registryOf = (handler: Work, job: object | null = { kind: "test" }): ProcedureRegistry =>
  createRegistry(
    definePackage("work", [
      createProcedure()
        .path(["work", "run"])
        .input(z.object({}))
        .output(z.unknown())
        .meta({ description: "A test procedure", ...(job === null ? {} : { job }) } as never)
        .handler((async (_input: unknown, context: { readonly metadata: Record<string, unknown> }) => handler(context)) as never)
        .build() as AnyProcedure,
    ]).module,
  );
const run = (handler: Work, options: LeaseMiddlewareOptions = {}, job?: object) =>
  invokePath(["work", "run"], {}, { registry: registryOf(handler, job), interceptors: [leaseMiddleware({ command: [process.execPath], ...options })] });
const reports = (report: Partial<RunReport>): Work => ({ metadata }) => {
  writeFileSync(reportOf(metadata), JSON.stringify({ ...RAN, ...report }));
  return "done";
};

describe("leaseMiddleware", () => {
  it("asks for a lease with --mem auto, a report and a lease that is required, and removes the report", async () => {
    let words: readonly string[] = [];
    let file = "";
    await run((context) => {
      words = jobLeaseOf(context.metadata) ?? [];
      file = reportOf(context.metadata);
      return reports({})(context);
    }, { holder: "h", wait: "5m" });
    expect(words).toEqual([process.execPath, "run", "--mem", "auto", "--key", '{"procedure":"work.run","kind":"test","input":{}}', "--holder", "h", "--wait", "5m", "--report", file, "--lease-required", "--"]);
    expect(existsSync(dirname(file))).toBe(false);
  });

  it.each([
    [{ outcome: "refused" }, "LEASE_REFUSED", "refused", false],
    [{ outcome: "wait-ended" }, "LEASE_WAIT_ENDED", "timeout", true],
    [{ outcome: "unavailable" }, "LEASE_UNAVAILABLE", "unavailable", true],
    [{ outcome: "invalid" }, "LEASE_INVALID", "invalid", false],
    [{ stop: "memory-limit" }, "LEASE_STOPPED", "exhausted", false],
    [{ stop: "loan" }, "LEASE_STOPPED", "exhausted", false],
    [{ stop: "signal" }, "LEASE_CUT", "aborted", false],
    [{ outcome: "no-lease", stop: "signal" }, "LEASE_CUT", "aborted", false],
  ] as const)("turns the report %j into %s, also when the procedure gives a result", async (report, code, kind, retryable) => {
    const error = await run(reports({ ...report, reason: "a reason" })).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(LeaseError);
    expect(error).toMatchObject({ code, retryable, procedure: "work.run" });
    expect(errorKind(error)?.kind).toBe(kind);
    expect(LEASE_ERROR_CODES).toContain(code);
  });

  it("keeps the result of a job that failed under its lease", async () => {
    expect(leaseErrorOf("work.run", { ...RAN, exitCode: 1 })).toBeUndefined();
    expect(await run(reports({ exitCode: 1 }))).toEqual({ kind: "value", value: "done" });
  });

  it("gives the error of the procedure when it started no command, and the lease error with that cause after a refusal", async () => {
    const failure = new Error("no such folder");
    await expect(run(() => { throw failure; })).rejects.toBe(failure);
    await expect(run((context) => { reports({ outcome: "refused" })(context); throw failure; })).rejects.toMatchObject({ code: "LEASE_REFUSED", cause: failure });
  });

  it.each([true, false])("gives no result for a run with no report, as from a headroom with no --report (required: %s)", async (required) => {
    await expect(run(() => ({ success: false, failed: 1 }), { required })).rejects.toMatchObject({ code: "LEASE_NOT_TAKEN" });
    const wrong: Work = ({ metadata }) => writeFileSync(reportOf(metadata), "{");
    await expect(run(wrong, { required })).rejects.toMatchObject({ code: "LEASE_NOT_TAKEN" });
  });

  it("gives the result of a job that ran with no lease", async () => {
    expect(await run(reports({ outcome: "no-lease", lease: null }), { required: false })).toEqual({ kind: "value", value: "done" });
  });

  it("gives a typed error for a job that the caller cut, and keeps the result of a job that ended before", async () => {
    const cut = (report: Partial<RunReport>, reason?: Error) => {
      const stop = new AbortController();
      const work: Work = (context) => { stop.abort(reason); return reports(report)(context); };
      return invokePath(["work", "run"], {}, { registry: registryOf(work), signal: stop.signal, interceptors: [leaseMiddleware({ command: [process.execPath] })] });
    };
    await expect(cut({ exitCode: 143, stop: "signal" })).rejects.toMatchObject({ code: "ABORTED" });
    await expect(cut({ exitCode: 143, stop: "signal" }, new DOMException("late", "TimeoutError"))).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(await cut({})).toEqual({ kind: "value", value: "done" });
  });

  it("gives no lease to a procedure with no resource model", async () => {
    let lease: unknown = "unset";
    const registry = registryOf(({ metadata }) => { lease = jobLeaseOf(metadata); return "done"; }, null);
    await invokePath(["work", "run"], {}, { registry, interceptors: [leaseMiddleware({ command: [process.execPath] })] });
    expect(lease).toBeUndefined();
  });

  it("tells that the program of headroom does not exist, and does not start the procedure", async () => {
    let started = false;
    for (const command of [["no-such-headroom"], [join(tmpdir(), "no-such-headroom")]]) {
      await expect(run(() => { started = true; }, { command })).rejects.toMatchObject({ code: "LEASE_UNAVAILABLE" });
    }
    expect(started).toBe(false);
  });

  it("reads the report of a stream at its end, and not before", async () => {
    const output = await run(async function* ({ metadata }: { readonly metadata: Record<string, unknown> }) {
      yield 1;
      reports({ outcome: "refused" })({ metadata });
    } as Work);
    if (output.kind !== "stream") throw new Error("the output is no stream");
    expect(await output.items.next()).toEqual({ done: false, value: 1 });
    await expect(output.items.next()).rejects.toMatchObject({ code: "LEASE_REFUSED" });
  });

  it("gives no error when the reader stops a stream", async () => {
    const output = await run(async function* () { yield 1; yield 2; } as Work);
    if (output.kind !== "stream") throw new Error("the output is no stream");
    await output.items.next();
    expect(await output.items.return()).toEqual({ done: true, value: undefined });
  });
});

describe("programFiles", () => {
  it("takes on Windows only a file that starts with no shell, and on Linux the name itself", () => {
    expect(programFiles("headroom", "win32")).toEqual(["headroom.com", "headroom.exe"]);
    expect(programFiles("headroom.cmd", "win32")).toEqual(["headroom.cmd.com", "headroom.cmd.exe"]);
    expect(programFiles("C:\\node\\node.EXE", "win32")).toEqual(["C:\\node\\node.EXE"]);
    expect(programFiles("headroom", "linux")).toEqual(["headroom"]);
  });
});

describe("the arguments of the commands", () => {
  it("puts the project of a build behind no option, and refuses a project that looks like an option", () => {
    expect(tscArgs({ project: "a", noEmit: true })).toEqual(["--project", "a", "--noEmit"]);
    expect(tscArgs({ project: "a", build: true })).toEqual(["--build", "a"]);
    expect(tscArgs({})).toEqual([]);
    expect(() => tscArgs({ project: "--init" })).toThrow();
  });

  it("keeps each value of a browser test as a value", () => {
    expect(playwrightArgs({ files: ["a.spec.ts"], projects: ["p"], grep: "--debug", workers: "50%" })).toEqual(["test", "a.spec.ts", "--project=p", "--grep=--debug", "--workers=50%"]);
    expect(playwrightArgs({})).toEqual(["test"]);
    expect(() => playwrightArgs({ files: ["--ui"] })).toThrow();
  });
});

describe("projectCli", () => {
  const empty = mkdtempSync(join(tmpdir(), "headroom-leased-empty-"));
  afterAll(() => rmSync(empty, { recursive: true, force: true }));

  it("finds the tool of the project, and gives a typed error when the project has none", () => {
    const { command, prefix } = projectCli(import.meta.dirname, ["no-such-package", "typescript"], "tsc");
    expect(command).toBe(process.execPath);
    expect(existsSync(prefix[0] ?? "")).toBe(true);
    try {
      projectCli(empty, ["no-such-package"], "x");
      expect.unreachable();
    } catch (error) {
      expect(errorKind(error)?.kind).toBe("not-found");
    }
  });
});
