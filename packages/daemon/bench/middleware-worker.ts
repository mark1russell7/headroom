/**
 * The worker of the case of the lease middleware. The timer of the gate calls a plain function, and the middleware is async. So the
 * worker runs the calls, and the plain function waits for it with `Atomics.wait`.
 *
 * The next step of each call is a stub: it writes the report of a run and starts no program. Thus the time of a call is the
 * time that the middleware adds: the typed call, the folder of the report, its read and the telemetry.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import type { Interceptor } from "@procedures/client";

/** The data of the worker. */
export interface MiddlewareWork {
  /** The folder of the checkout. */
  readonly root: string;
  /** The count of calls of one request. */
  readonly times: number;
  /** Two numbers: the state of the last request (0 waits, 1 is done, 2 failed), and the count of the calls that had a lease. */
  readonly shared: SharedArrayBuffer;
}

const REPORT = JSON.stringify({ version: 1, outcome: "ran", exitCode: 0, lease: "bench", reason: null, kind: "typecheck", rung: "job", runs: 3, predictedMb: 100, predictedLowMb: 70, predictedHighMb: 90, leaseMb: 100, peakMb: 80, waitMs: 5, stop: null });
/** The procedure of each call: it has a resource model, as `tsc.check` has. */
const procedure = { path: ["tsc", "check"], metadata: { job: { kind: "typecheck", inputs: ["project"] } } };

const port = parentPort;
if (port === null) throw new Error("middleware-worker.ts runs only as a worker");
const { root, times, shared } = workerData as MiddlewareWork;
const state = new Int32Array(shared);
const { leaseMiddleware } = (await import(pathToFileURL(join(root, "packages/leased/src/middleware.ts")).href)) as { leaseMiddleware: (options: { command: readonly string[] }) => Interceptor };
const middleware = leaseMiddleware({ command: [process.execPath] });

/** This function makes one call. It gives true when the words of the lease came to the next step, and the result came back. */
async function call(): Promise<boolean> {
  let leased = false;
  const invocation = { path: procedure.path, procedure, input: { project: "tsconfig.json" }, metadata: {} } as unknown as Parameters<Interceptor>[0];
  const next = (async (change?: { readonly metadata?: Readonly<Record<string, unknown>> }) => {
    const words = Object.values(change?.metadata ?? {}).find((value): value is readonly string[] => Array.isArray(value)) ?? [];
    const file = words[words.indexOf("--report") + 1];
    if (words.includes("--report") && file !== undefined) {
      leased = true;
      await writeFile(file, REPORT);
    }
    return { kind: "value", value: "done" };
  }) as unknown as Parameters<Interceptor>[1];
  const output = await middleware(invocation, next);
  return leased && output.kind === "value" && output.value === "done";
}

port.on("message", () => {
  void (async () => {
    let leased = 0;
    for (let time = 0; time < times; time++) if (await call()) leased++;
    state[1] = leased;
    return 1;
  })()
    .catch(() => 2)
    .then((end) => {
      Atomics.store(state, 0, end);
      Atomics.notify(state, 0);
    });
});
port.postMessage("ready");
