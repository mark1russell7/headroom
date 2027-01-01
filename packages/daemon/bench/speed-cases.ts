/**
 * The cases of the speed gate of the daemon. Each case loads the code from the checkout `root`, so one script times the base
 * commit and the head.
 *
 * `readingsOf` runs at each collection of the metrics, for each call of `readings.status` and for each host that reads this
 * one. Its cost grows with the count of the leases. The large case shows a cost that grows as the square of the count.
 *
 * `readCommand` runs in the client of each `headroom run` and in the hook of each command. The long case shows a cost that grows
 * as the square of the count of words.
 *
 * `leaseMiddleware` runs around each call of a procedure with a resource model. Its case has a stub for the command, so its time is
 * the time that the middleware adds to a call.
 */
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { Lease } from "@headroom/core";
import { canonicalJson, sha256Hex } from "@mark1russell7/rigor-generators";
import type { SpeedArm, SpeedCase } from "@mark1russell7/rigor-bench/speed-gate";
import type { readCommand } from "../src/command-call.ts";
import type { readingsOf } from "../src/readings.ts";
import type { MiddlewareWork } from "./middleware-worker.ts";

/** The part of the module of the readings that a case loads. A base commit from before the function does not have it. */
interface ReadingsModule {
  readonly readingsOf?: typeof readingsOf;
}
/** The part of the module of the mapper that a case loads. */
interface CommandModule {
  readonly readCommand?: typeof readCommand;
}
type StatusPart = Parameters<typeof readingsOf>[0];

const AT = 1_800_000_000_000;

/** This function gives the lease `index`. Each fourth lease is an outer lease, and the three after it are its inner leases. */
function lease(index: number): Lease {
  const outer = index - (index % 4);
  const state = index % 5 === 0 ? "waiting" : "granted";
  return {
    id: `lease-${index}`,
    holder: "bench",
    job: "pnpm test",
    amounts: { memory: 512 + index },
    priority: 0,
    pid: null,
    ttlMs: 60_000,
    state,
    requestedAt: AT - index * 1000,
    grantedAt: state === "granted" ? AT - index * 500 : null,
    endedAt: null,
    heartbeatAt: AT,
    reason: state === "granted" ? null : index % 2 === 0 ? "waits until ac" : "waits for memory: 2048 MB free of 4096 MB",
    peakMb: null,
    ...(index === outer ? {} : { parent: `lease-${outer}` }),
  };
}

/** This function gives the status of a computer with `count` leases. An inner lease comes before its outer lease, as in a list by time. */
export function statusOf(count: number): StatusPart {
  return {
    at: AT,
    memory: { totalMb: 32_000, availableMb: 12_000, commitMb: 20_000, commitLimitMb: 40_000, kernelPagedMb: 500, kernelNonpagedMb: 300 },
    starts: { perMinute: 42, exact: false, spanMs: 600_000, owners: [], jobs: [] },
    disks: [{ mount: "/", freeMb: 50_000, totalMb: 200_000, dropMbPerHour: 12, dropSpread: null, droppedMb: 0, windowMinutes: 60, trend: null, swing: null }],
    leases: Array.from({ length: count }, (_, index) => lease(count - 1 - index)),
  };
}

/** This function gives the case of the readings of `count` leases. */
function readingsCase(count: number): SpeedCase {
  return async (root: string): Promise<SpeedArm | undefined> => {
    const module = (await import(pathToFileURL(join(root, "packages/daemon/src/readings.ts")).href)) as ReadingsModule;
    const read = module.readingsOf;
    if (read === undefined) return undefined;
    const status = statusOf(count);
    return { run: () => read(status, "bench"), hash: sha256Hex(canonicalJson(read(status, "bench"))) };
  };
}

/** This function gives a command with `files` test files. */
export function commandOf(files: number): readonly string[] {
  return ["pnpm", "exec", "vitest", "run", "--maxWorkers=1", "--config", "unit.config.ts", ...Array.from({ length: files }, (_, index) => `src/part-${index}.test.ts`)];
}

/** This function gives the case of the mapper: `times` reads of a command with `files` test files. */
function commandCase(files: number, times: number): SpeedCase {
  return async (root: string): Promise<SpeedArm | undefined> => {
    const file = join(root, "packages/daemon/src/command-call.ts");
    if (!existsSync(file)) return undefined;
    const { readCommand: read } = (await import(pathToFileURL(file).href)) as CommandModule;
    if (read === undefined) return undefined;
    const argv = commandOf(files);
    const run = (): unknown => {
      let last: unknown;
      for (let time = 0; time < times; time++) last = read(argv);
      return last;
    };
    return { run, hash: sha256Hex(canonicalJson(read(argv))) };
  };
}

/** The longest wait for one request of the worker. */
const WORKER_WAIT_MS = 60_000;

/** This function gives the case of the middleware: `times` calls through it, one after the other, with a stub for the command. */
function middlewareCase(times: number): SpeedCase {
  return async (root: string): Promise<SpeedArm | undefined> => {
    if (!existsSync(join(root, "packages/leased/src/middleware.ts"))) return undefined;
    const shared = new SharedArrayBuffer(8);
    const state = new Int32Array(shared);
    const workerData: MiddlewareWork = { root, times, shared };
    const worker = new Worker(new URL("middleware-worker.ts", import.meta.url), { workerData });
    await once(worker, "message");
    // The child of the gate ends after its last sample, and the worker must not hold it.
    worker.unref();
    const run = (): number => {
      Atomics.store(state, 0, 0);
      worker.postMessage("run");
      Atomics.wait(state, 0, 0, WORKER_WAIT_MS);
      const leased = Atomics.load(state, 1);
      if (Atomics.load(state, 0) !== 1 || leased !== times) throw new Error(`${leased} of ${times} calls of the middleware had a lease`);
      return leased;
    };
    return { run, hash: sha256Hex(canonicalJson(run())) };
  };
}

/** The id of the case of the middleware. The child of the gate holds this case to one core. */
export const MIDDLEWARE_CASE = "50 calls through the lease middleware";

/** The cases by id. */
export const CASES: Readonly<Record<string, SpeedCase>> = {
  "readings of 10 leases": readingsCase(10),
  "readings of 1000 leases": readingsCase(1000),
  "100 reads of a command with 3 files": commandCase(3, 100),
  "a read of a command with 1000 files": commandCase(1000, 1),
  [MIDDLEWARE_CASE]: middlewareCase(50),
};
