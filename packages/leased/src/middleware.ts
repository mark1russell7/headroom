/**
 * The middleware that runs each procedure with a resource model under a lease of headroom.
 *
 * `@procedures/client` has the contract: `metadata.job` tells the resource model, and `jobLeaseInterceptor` puts the words
 * `headroom run --mem auto --key <call> --` before the command. The prediction, the wait and the record of the peak are in
 * `headroom run`, for a person and for a procedure alike. This module adds the part that the command alone cannot give: it
 * reads the report of the run (`--report`). Thus the caller gets a typed error, and the telemetry gets the lease.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseRunReport, type RunReport } from "@headroom/core";
import { context } from "@opentelemetry/api";
import { headroomLease, InvocationError, jobCallOf, jobLeaseInterceptor, type HeadroomLeaseOptions, type Interceptor, type ProcedurePath } from "@procedures/client";
import { findInPath } from "@procedures/shell/cli";
import { LeaseError, leaseErrorOf } from "./lease-error.ts";
import { startLeasedCall, type LeasedOutcome } from "./telemetry.ts";

/** The options of `leaseMiddleware`. */
export interface LeaseMiddlewareOptions extends HeadroomLeaseOptions {
  /** With `false`, a command runs with no lease when no daemon answers. The default is `true`: the call then fails. */
  readonly required?: boolean | undefined;
  /**
   * With `true`, a call fails when its procedure has a resource model and ran no command under the lease. A test uses it.
   * The default is `false`: the call gives a warning and a point with the outcome `not-taken`.
   */
  readonly strict?: boolean | undefined;
}

/** This function tells if the program of a lease exists: a file, or a name in a folder of PATH. */
function programExists(program: string): boolean {
  if (basename(program) !== program) return existsSync(program);
  const names = process.platform === "win32" ? [program, `${program}.exe`] : [program];
  return findInPath((folder) => (names.some((name) => existsSync(join(folder, name))) ? { command: program, prefix: [] } : undefined)) !== undefined;
}

async function readReport(file: string): Promise<RunReport | null> {
  try {
    return parseRunReport(await readFile(file, "utf8"));
  } catch {
    // The procedure started no command under the lease, or the caller stopped the run before its end.
    return null;
  }
}

/** This function gives the error of a call that its caller stopped: `TIMEOUT` after a time limit, else `ABORTED`. */
function cutError(path: ProcedurePath, signal: AbortSignal | undefined): InvocationError {
  const name = path.join(".");
  return signal?.reason instanceof Error && signal.reason.name === "TimeoutError"
    ? new InvocationError("TIMEOUT", `${name}: the time limit of the call passed, and headroom stopped the job`, path)
    : new InvocationError("ABORTED", `${name}: the caller stopped the call, and headroom stopped the job`, path);
}

/** This function gives the items of a stream, and calls `end` one time at its end, its error or the stop of its reader. */
async function* untilEnd(items: AsyncGenerator<unknown, void, undefined>, end: (failure: unknown, stopped: boolean) => Promise<void>): AsyncGenerator<unknown, void, undefined> {
  let done = false;
  try {
    yield* items;
    done = true;
  } catch (error) {
    await end(error, false);
    throw error;
  } finally {
    if (!done) await end(undefined, true);
  }
  await end(undefined, false);
}

/**
 * This function makes the middleware. A host gives it to its server, or to `invokePath`:
 *
 * ```ts
 * new ProcedureServer({ interceptors: [leaseMiddleware({ holder: "my-host", wait: "10m" })] });
 * ```
 *
 * The time limit of a call includes the wait for its lease. When the caller stops the call, headroom stops each process of
 * the job and ends the lease.
 */
export function leaseMiddleware(options: LeaseMiddlewareOptions = {}): Interceptor {
  const words = headroomLease(options);
  const program = options.command?.[0] ?? "headroom";
  // A procedure with no resource model gets no lease, also when an outer call has one.
  const none = jobLeaseInterceptor({ lease: () => undefined });
  return async (invocation, next) => {
    const call = jobCallOf(invocation.procedure, invocation.input);
    if (call === undefined) return none(invocation, next);
    const leased = startLeasedCall(call);
    if (!programExists(program)) {
      const error = new LeaseError("LEASE_UNAVAILABLE", call.procedure, `this computer has no program ${program}, and the command did not start`);
      leased.end({ outcome: "unavailable", report: null, error });
      throw error;
    }
    const folder = await mkdtemp(join(tmpdir(), "headroom-lease-"));
    const file = join(folder, "report.json");
    let ended = false;
    const end = async (failure: unknown, stopped: boolean): Promise<void> => {
      if (ended) return;
      ended = true;
      const report = await readReport(file);
      await rm(folder, { recursive: true, force: true });
      const aborted = invocation.signal?.aborted === true;
      // A job that ended before the stop has a full result. The result of a job that the stop cut is no answer.
      if (stopped || (aborted && !(report?.outcome === "ran" && report.stop === null))) {
        const error = failure ?? (stopped ? undefined : cutError(invocation.path, invocation.signal));
        leased.end({ outcome: "stopped", report, error });
        if (failure === undefined && error !== undefined) throw error;
        return;
      }
      const outcome: LeasedOutcome = report?.outcome ?? (failure === undefined ? "not-taken" : "failed");
      const error =
        report !== null
          ? leaseErrorOf(call.procedure, report, failure)
          : outcome === "not-taken" && options.strict === true
            ? new LeaseError("LEASE_NOT_TAKEN", call.procedure, "the procedure has a resource model, and it ran no command under its lease")
            : undefined;
      leased.end({ outcome, report, error: error ?? failure });
      if (error !== undefined) throw error;
    };
    const interceptor = jobLeaseInterceptor({
      lease: () => [...words(call).slice(0, -1), "--report", file, ...(options.required === false ? [] : ["--lease-required"]), "--"],
    });
    let output: Awaited<ReturnType<typeof next>>;
    try {
      output = await context.with(leased.context, () => interceptor(invocation, next));
    } catch (error) {
      await end(error, false);
      throw error;
    }
    if (output.kind === "stream") return { kind: "stream", items: untilEnd(output.items, end) };
    await end(undefined, false);
    return output;
  };
}
