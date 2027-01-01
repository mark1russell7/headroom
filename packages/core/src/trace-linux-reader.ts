/**
 * The reader of the start trace of Linux (H285). It runs in a worker thread of the daemon, so a sync wait on the socket
 * does not stop the event loop. It reads the process events of the kernel, and the name of each new process at its exec.
 *
 * It sends the trace events to the daemon in batches, at most one batch each `postEveryMs`. Each batch has the processor
 * time of the thread: the cost of the trace. The first batch comes when the kernel accepted the listener.
 *
 * It imports no module of the engine: only the tree of the events and the parsers of `/proc`.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { SYSTEM_CALL } from "./error-kinds.ts";
import { readFileSync } from "node:fs";
import { getSystemErrorName } from "node:util";
import { parentPort, receiveMessageOnPort, workerData, type MessagePort } from "node:worker_threads";
import koffi from "koffi";
import { commandLabel } from "./git-callers.ts";
import { readBootTime, ticksToMs } from "./linux-clock.ts";
import { parseProcEvent, ProcTree, procRequest, type ProcFacts } from "./linux-proc-events.ts";
import { isEnded, parseStat } from "./linux-stat.ts";
import type { TraceEvent } from "./trace.ts";

/** The data of the worker. */
export interface LinuxReaderData {
  /** The folder of `/proc`. */
  readonly root: string;
  /** The longest time between two batches. */
  readonly postEveryMs: number;
  /** The port that gives the roots (`LinuxCover`) and the word `stop`. */
  readonly orders: MessagePort;
}

/** A root for the reader: the key of the trace and the process. */
export interface LinuxCover {
  readonly key: number;
  readonly pid: number;
}

/** One batch of the reader. */
export interface LinuxBatch {
  readonly events: readonly TraceEvent[];
  /** The processor time of the reader thread since its start, in ms. */
  readonly cpuMs: number;
  /** The process starts of the computer since the start of the trace. */
  readonly starts: number;
  /** The times that the kernel dropped events because the socket was full. */
  readonly losses: number;
  /** The reason when the reader stopped with an error. */
  readonly failure?: string;
}

const AF_NETLINK = 16;
const SOCK_DGRAM_CLOEXEC = 0o2000002;
const NETLINK_CONNECTOR = 11;
const SOL_SOCKET = 1;
const SO_RCVBUF = 8;
const SO_RCVTIMEO = 20;
const CLOCK_THREAD_CPUTIME_ID = 3;
/** The size that the reader asks for the socket. The kernel gives at most `net.core.rmem_max`. */
const RECEIVE_BYTES = 4 * 1024 * 1024;
/** The longest wait for an event. After it, the reader takes the new roots. */
const WAIT_MS = 200;
/** The time between two reads of the new roots while events come. */
const ORDERS_EVERY_MS = 50;
/** The longest wait for the answer of the kernel. A kernel with no process connector gives no answer. */
const ACK_MS = 3000;

const libc = koffi.load(null);
const socket = libc.func("int socket(int domain, int type, int protocol)");
const bind = libc.func("int bind(int fd, _In_ uint8_t *address, uint32_t length)");
const setOption = libc.func("int setsockopt(int fd, int level, int name, _In_ uint8_t *value, uint32_t length)");
const send = libc.func("long send(int fd, _In_ uint8_t *bytes, size_t length, int flags)");
const recv = libc.func("long recv(int fd, _Out_ uint8_t *bytes, size_t length, int flags)");
const close = libc.func("int close(int fd)");
const clock = libc.func("int clock_gettime(int id, _Out_ int64_t *time)");

const errorName = (): string => getSystemErrorName(-koffi.errno());

/** This function gives the processor time of this thread, in ms. */
function cpuMs(): number {
  const time = [0n, 0n];
  clock(CLOCK_THREAD_CPUTIME_ID, time);
  return Number(time[0]) * 1000 + Number(time[1]) / 1e6;
}

/** This function opens a socket that gets the process events. It throws with the name of the failed call. */
function listen(ack: number): number {
  const fd = Number(socket(AF_NETLINK, SOCK_DGRAM_CLOEXEC, NETLINK_CONNECTOR));
  if (fd < 0) throw withErrorKind(new Error(`the kernel has no process connector (socket ${errorName()})`), SYSTEM_CALL);
  const size = new Uint8Array(new Int32Array([RECEIVE_BYTES]).buffer);
  setOption(fd, SOL_SOCKET, SO_RCVBUF, size, 4);
  const wait = new Uint8Array(new BigInt64Array([0n, BigInt(WAIT_MS * 1000)]).buffer);
  setOption(fd, SOL_SOCKET, SO_RCVTIMEO, wait, 16);
  // sockaddr_nl: the family, the padding, the port ID (0: the kernel gives one) and the groups (CN_IDX_PROC).
  const address = new Uint8Array(12);
  const view = new DataView(address.buffer);
  view.setUint16(0, AF_NETLINK, true);
  view.setUint32(8, 1, true);
  const request = procRequest("listen", ack);
  const step = Number(bind(fd, address, address.length)) < 0 ? "bind" : Number(send(fd, request, request.length, 0)) < 0 ? "send" : null;
  if (step === null) return fd;
  const name = errorName();
  close(fd);
  throw withErrorKind(new Error(`the kernel refused the process events (${step} ${name}). Linux before 6.6 needs CAP_NET_ADMIN`), "refused");
}

function run(): void {
  const port = parentPort;
  if (port === null) return;
  const { root, postEveryMs, orders } = workerData as LinuxReaderData;
  const bootAt = readBootTime(root);
  const facts = (pid: number): ProcFacts | null => {
    try {
      const text = readFileSync(`${root}/${pid}/stat`, "utf8");
      const stat = parseStat(text);
      if (stat === null) return null;
      return { name: stat.name, created: stat.startTicks === undefined || bootAt === undefined ? null : ticksToMs(stat.startTicks, bootAt), ended: isEnded(text) };
    } catch {
      // The process ended, and its parent took its exit status.
      return null;
    }
  };
  let events: TraceEvent[] = [];
  let losses = 0;
  /** The label holds the subcommand or the script only, so no argument of a command leaves this function. */
  const command = (pid: number, name: string): string | null => {
    try {
      return commandLabel(name, readFileSync(`${root}/${pid}/cmdline`, "utf8").split("\0").slice(0, -1));
    } catch {
      return null;
    }
  };
  const tree = new ProcTree(facts, (event) => events.push(event), command);
  const post = (failure?: string): void => {
    port.postMessage({ events, cpuMs: cpuMs(), starts: tree.starts, losses, ...(failure === undefined ? {} : { failure }) } satisfies LinuxBatch);
    events = [];
  };
  let fd: number;
  try {
    fd = listen(process.pid);
  } catch (error) {
    post(error instanceof Error ? error.message : String(error));
    orders.close();
    return;
  }
  const bytes = new Uint8Array(8192);
  const view = new DataView(bytes.buffer);
  const openedAt = Date.now();
  let postedAt = openedAt;
  let orderedAt = 0;
  let ready = false;
  let failure: string | undefined;
  let stop = false;
  while (!stop && failure === undefined) {
    const length = Number(recv(fd, bytes, bytes.length, 0));
    // The error comes first, because each other call can change it.
    const error = length < 0 ? errorName() : null;
    const now = Date.now();
    if (error === null) {
      const event = parseProcEvent(view, length);
      if (event?.type === "ack") {
        // Each listener of the computer gets each answer.
        if (event.ack === process.pid + 1 && !ready) {
          if (event.error !== 0) failure = `the kernel refused the process events (${getSystemErrorName(-event.error)}). Linux before 6.6 needs CAP_NET_ADMIN`;
          else {
            ready = true;
            post();
          }
        }
      } else if (event !== null) tree.add(event, now);
    } else if (error === "ENOBUFS") {
      losses += 1;
      tree.resync(now);
    } else if (error !== "EAGAIN" && error !== "EINTR") failure = `the socket of the process events failed (recv ${error})`;
    if (!ready && failure === undefined && now - openedAt > ACK_MS) failure = "the kernel gave no answer about the process events. A container has none";
    if (error !== null || now - orderedAt >= ORDERS_EVERY_MS) {
      orderedAt = now;
      for (let order = receiveMessageOnPort(orders); order !== undefined; order = receiveMessageOnPort(orders)) {
        if (order.message === "stop") stop = true;
        else {
          const { key, pid } = order.message as LinuxCover;
          tree.cover(key, pid, now);
        }
      }
    }
    tree.flush(now);
    if (ready && now - postedAt >= postEveryMs) {
      post();
      postedAt = now;
    }
  }
  const request = procRequest("ignore", process.pid);
  send(fd, request, request.length, 0);
  close(fd);
  post(failure);
  orders.close();
}

run();
