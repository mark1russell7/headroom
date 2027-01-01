/**
 * The start trace of Linux (H285): the process events of the kernel (the process connector of netlink), read by a worker
 * thread (`trace-linux-reader.ts`). `trace.ts` tells the design, and `linux-proc-events.ts` has the tree of the events.
 *
 * - The kernel tells each fork, exec and exit, so the trace moves no process and changes no cgroup. A child cannot leave
 *   the trace, so the option `hold` has no effect.
 * - From Linux 6.6, each user can read the events. An older kernel needs `CAP_NET_ADMIN`. Then the trace fails with that
 *   reason, and the daemon uses the reads of the processes only.
 * - The kernel drops events when the socket is full. The trace counts these losses, and the reader examines each process.
 */

import { existsSync } from "node:fs";
import { MessageChannel, Worker } from "node:worker_threads";
import type { LinuxBatch, LinuxCover, LinuxReaderData } from "./trace-linux-reader.ts";
import type { StartTrace, TraceEvent } from "./trace.ts";

/** The longest time between two batches of the reader. */
const POST_EVERY_MS = 1000;

/** The trace of Linux: the trace of each platform, with the count of all the starts of the computer. */
export interface LinuxStartTrace extends StartTrace {
  /** This function gives the process starts of the computer since the start of the trace, or `undefined` before the first batch. */
  starts(): number | undefined;
}

/** This function starts the trace: it starts the reader thread. `root` is the folder of `/proc`. */
export function linuxStartTrace(root = "/proc"): LinuxStartTrace {
  const keys = new Set<number>();
  let events: TraceEvent[] = [];
  let last: LinuxBatch | null = null;
  let nextKey = 1;
  let failure: string | null = null;
  let closed = false;
  const orders = new MessageChannel();
  orders.port1.unref();
  const workerData: LinuxReaderData = { root, postEveryMs: POST_EVERY_MS, orders: orders.port2 };
  const worker = new Worker(new URL("./trace-linux-reader.ts", import.meta.url), { workerData, transferList: [orders.port2] });
  // The reader is a helper: it does not keep the daemon alive.
  worker.unref();
  worker.on("message", (batch: LinuxBatch) => {
    if (closed) return;
    last = batch;
    failure ??= batch.failure ?? null;
    for (const event of batch.events) if (event.type === "empty") keys.delete(event.key);
    events.push(...batch.events);
  });
  worker.on("error", (error: unknown) => {
    failure ??= `the reader failed: ${error instanceof Error ? error.message : String(error)}`;
  });
  worker.once("exit", () => {
    orders.port1.close();
    if (!closed) failure ??= "the reader stopped";
  });
  return {
    cover(pid: number): number | null {
      if (closed || failure !== null || !existsSync(`${root}/${pid}`)) return null;
      const key = nextKey++;
      keys.add(key);
      orders.port1.postMessage({ key, pid } satisfies LinuxCover);
      return key;
    },
    drain(): readonly TraceEvent[] {
      const out = events;
      events = [];
      return out;
    },
    cpuMs: () => last?.cpuMs ?? 0,
    jobs: () => keys.size,
    failure: () => failure,
    commands: true,
    losses: () => last?.losses ?? 0,
    ready: () => last !== null && failure === null,
    starts: () => (failure === null ? last?.starts : undefined),
    close(): void {
      if (closed) return;
      closed = true;
      orders.port1.postMessage("stop");
      keys.clear();
      events = [];
    },
  };
}
