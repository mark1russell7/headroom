/**
 * The reader of the start trace (H188). It runs in a worker thread of the daemon, so a sync wait on the completion port
 * does not stop the event loop. For each new process, it reads the name and the parent at once, and it keeps a handle to
 * the process until its exit. Thus it gets the exit code, also of a process that ends after 10 ms.
 *
 * It sends the messages to the daemon in batches, at most one batch each `postEveryMs`. Each batch has the processor
 * time of the thread: the cost of the trace. A packet with the stop key stops it. Only `trace-windows.ts` starts this file, on Windows.
 *
 * With a `logPath`, it also writes each start and each exit to the start log (H193), at most `writeEveryMs` after the
 * creation of the process. Each start row has the command line and the exact creation time, so the pid of a crash dump names
 * its program. `start-log-pace.ts` gives the time of each commit, each copy of the WAL and each prune (H199).
 * An error of the log stops the log, and the trace goes on.
 *
 * The daemon decides the owner of each start, and it sends the owners back on the port `owners`. The thread loop does not
 * read messages, so the reader takes them with `receiveMessageOnPort`. The writer puts each owner on its row at the next commit.
 *
 * It sends an empty batch when its loop starts. The trace is ready at that message. The modules of the thread load in
 * approximately 170 ms, and a short process that ends in that time has no name.
 *
 * The reader names a process only while the process is there. So for each packet set of the port, it first opens all the
 * new processes, and then reads the facts of each (H213). A slow read of one command line does not lose the next process.
 *
 * It also sends each `git worktree remove` to the daemon, at once, with its working folder and its parents. The daemon then
 * looks for links in the tree (`removal-watch.ts`). That look is not in this thread, because it delays the next rows.
 *
 * It imports no module of the engine. It imports only types, the process reads of Windows, the command line of a removal,
 * the reasons of a miss and the start log.
 */

import { parentPort, receiveMessageOnPort, workerData, type MessagePort } from "node:worker_threads";
import koffi from "koffi";
import { removalArguments, type ChainLink, type RemovalStart } from "./removal-command.ts";
import { filetimeMs, START_LOG_ADOPT_MS, START_LOG_CHECKPOINT_EVERY_MS, START_LOG_PRUNE_EVERY_MS, START_LOG_PRUNE_ROWS, START_LOG_REUSE_MS, StartLogWriter, type ExitRow, type StartLogStats, type StartOwner, type StartRow } from "./start-log.ts";
import { StartLogPace } from "./start-log-pace.ts";
import { missReason } from "./start-misses.ts";
import type { TraceBatch, TraceEvent } from "./trace.ts";
import { closeProcess, commandLine, createTime, exitCode, imagePath, openError, openQuery, parentPid, workingFolder } from "./windows-process-facts.ts";

/** The data of the worker. */
interface ReaderData {
  /** The completion port of the jobs. */
  readonly port: number;
  /** The longest time between two batches. */
  readonly postEveryMs: number;
  /** The key that stops the reader. */
  readonly stopKey: number;
  /** The file of the start log, or `null` for no log. */
  readonly logPath: string | null;
  /** The longest time from the creation of a process to the start of the commit of its row. */
  readonly writeEveryMs: number;
  /** The port that gives the owners of the starts (`StartOwner`), or none for no owners. */
  readonly owners?: MessagePort;
}

const kernel32 = koffi.load("kernel32.dll");
const dequeue = kernel32.func(
  "int __stdcall GetQueuedCompletionStatusEx(intptr_t port, _Out_ uint8_t *entries, uint32_t count, _Out_ uint32_t *removed, uint32_t ms, int alertable)",
);
const lastError = kernel32.func("uint32_t __stdcall GetLastError()");
const currentThread = kernel32.func("intptr_t __stdcall GetCurrentThread()");
const threadTimes = kernel32.func(
  "int __stdcall GetThreadTimes(intptr_t thread, _Out_ uint64_t *creation, _Out_ uint64_t *exit, _Out_ uint64_t *kernel, _Out_ uint64_t *user)",
);

// The messages of a job (JOBOBJECT_ASSOCIATE_COMPLETION_PORT): the message is in dwNumberOfBytesTransferred, and the ID
// of the process is in lpOverlapped.
const MESSAGE_ACTIVE_PROCESS_ZERO = 4;
const MESSAGE_NEW_PROCESS = 6;
const MESSAGE_EXIT_PROCESS = 7;
const MESSAGE_ABNORMAL_EXIT_PROCESS = 8;
// OVERLAPPED_ENTRY on 64-bit Windows: lpCompletionKey at 0, lpOverlapped at 8, Internal at 16 and
// dwNumberOfBytesTransferred at 24, 32 bytes in all.
const ENTRY_SIZE = 32;
const ENTRIES = 128;
/** The error of a wait that ended with no packet. Another error, for example a closed port, stops the reader. */
const WAIT_TIMEOUT = 258;
/** The most parents whose command lines the reader keeps. */
const PARENTS_KEPT = 4096;
/** The most parents of a `git worktree remove` that the reader names. */
const CHAIN_DEPTH = 8;

const data = workerData as ReaderData;
const entries = new Uint8Array(ENTRY_SIZE * ENTRIES);
const view = new DataView(entries.buffer);
const removed = [0];
const times = { creation: [0n], exit: [0n], kernel: [0n], user: [0n] };
/** The handle of each live process of the trace, for its exit code, with its creation time when the log reads it. */
const held = new Map<number, { readonly handle: number; created: bigint | null }>();
/** An open of a new process: its handle, or 0 with the error of Windows. */
interface Opened {
  readonly handle: number;
  readonly error: number;
}
/** The open of each new process of the current packet set, before the reads of the facts (H213). */
const earlyHandles = new Map<number, Opened>();
/** The command line of each recent parent, with its creation time: a new process with the pid of the parent is not the parent. */
const parents = new Map<number, { readonly created: bigint; readonly command: string | null }>();
/** The time of the last exit of each pid of the trace, for `reuseMs`. */
const exitedAt = new Map<number, number>();

/** This function gives the processor time of this thread, in ms. The times are in units of 100 ns. */
function cpuMs(): number {
  threadTimes(currentThread(), times.creation, times.exit, times.kernel, times.user);
  return Number((times.kernel[0] ?? 0n) + (times.user[0] ?? 0n)) / 10_000;
}

/** This function opens a new process, and keeps the error of a refusal. */
function open(pid: number): Opened {
  const handle = openQuery(pid);
  return { handle, error: handle === 0 ? openError() : 0 };
}

/**
 * This function gives the start of the process with the ID of the parent of a new process. When `log` is true, it also
 * gives its command line. The book compares that start with the start of its known process with the ID (`TraceBook.add`). The
 * command line is `null` when the parent is gone or is not older.
 */
function parentFacts(ppid: number | null, created: bigint | null, log: boolean): { readonly created: bigint | null; readonly command: string | null } {
  if (ppid === null || ppid === 0) return { created: null, command: null };
  const own = held.get(ppid);
  const handle = own?.handle ?? openQuery(ppid);
  if (handle === 0) return { created: null, command: null };
  try {
    const parentCreated = own?.created ?? createTime(handle);
    if (own !== undefined) own.created = parentCreated;
    if (!log || parentCreated === null || (created !== null && parentCreated > created)) return { created: parentCreated, command: null };
    const known = parents.get(ppid);
    if (known !== undefined && known.created === parentCreated) return { created: parentCreated, command: known.command };
    const text = commandLine(handle);
    if (parents.size >= PARENTS_KEPT) parents.clear();
    parents.set(ppid, { created: parentCreated, command: text });
    return { created: parentCreated, command: text };
  } finally {
    if (own === undefined) closeProcess(handle);
  }
}

/**
 * This function gives the parents of a process, the nearest first. Windows gives the ID of an ended process to a new one, so
 * the chain stops at a parent that started after its child.
 */
function parentChain(ppid: number | null, created: bigint | null): ChainLink[] {
  const chain: ChainLink[] = [];
  let next = ppid;
  let child = created;
  while (next !== null && next !== 0 && child !== null && chain.length < CHAIN_DEPTH) {
    const handle = openQuery(next);
    if (handle === 0) break;
    try {
      const start = createTime(handle);
      if (start === null || start > child) break;
      const path = imagePath(handle);
      chain.push({ pid: next, name: path === null ? null : path.slice(path.lastIndexOf("\\") + 1), command: commandLine(handle) });
      child = start;
      next = parentPid(handle);
    } finally {
      closeProcess(handle);
    }
  }
  return chain;
}

/** The facts of a new process: its event, its row of the log and its removal of a worktree, when it is one. */
interface Started {
  readonly event: TraceEvent;
  readonly row: StartRow | null;
  readonly removal: RemovalStart | null;
}

/** This function reads the facts of a new process, and keeps a handle to it. */
function started(key: number, pid: number, at: number, log: boolean): Started {
  const old = held.get(pid);
  if (old !== undefined) closeProcess(old.handle);
  held.delete(pid);
  const exited = exitedAt.get(pid);
  exitedAt.delete(pid);
  const reuse = (createdAt: number): number | null => (exited !== undefined && createdAt - exited < START_LOG_REUSE_MS ? createdAt - exited : null);
  const { handle, error } = earlyHandles.get(pid) ?? open(pid);
  earlyHandles.delete(pid);
  if (handle === 0) {
    const miss = missReason({ error });
    const row = log ? { at, key, pid, ppid: null, created: null, image: null, command: null, parentCommand: null, reuseMs: reuse(at), miss } : null;
    return { event: { type: "start", key, pid, ppid: null, name: null, at, miss }, row, removal: null };
  }
  const holder = { handle, created: null as bigint | null };
  held.set(pid, holder);
  const path = imagePath(handle);
  const ppid = parentPid(handle);
  // The starts of the process and of its parent let the book tell a parent from a new process with the same ID.
  const created = createTime(handle);
  holder.created = created;
  const name = path === null ? null : path.slice(path.lastIndexOf("\\") + 1);
  // With no log, only git needs its command line.
  const command = log || name?.toLowerCase() === "git.exe" ? commandLine(handle) : null;
  const miss = missReason({ image: path, ...(log ? { command } : {}), exitCode: () => exitCode(handle) });
  const parent = parentFacts(ppid, created, log);
  const event: TraceEvent = {
    type: "start",
    key,
    pid,
    ppid,
    name,
    at,
    created: created === null ? null : filetimeMs(created),
    parentCreated: parent.created === null ? null : filetimeMs(parent.created),
    miss,
  };
  const removal = command !== null && removalArguments(command) !== null ? { at, pid, command, folder: workingFolder(pid), chain: parentChain(ppid, created) } : null;
  if (!log) return { event, row: null, removal };
  const reuseMs = reuse(created === null ? at : filetimeMs(created));
  return { event, row: { at, key, pid, ppid, created, image: path, command, parentCommand: parent.command, reuseMs, miss }, removal };
}

/** This function reads the exit code of an ended process and closes its handle. It gives the event and the creation time. */
function ended(key: number, pid: number, at: number): { readonly event: TraceEvent; readonly created: bigint | null } {
  const holder = held.get(pid);
  held.delete(pid);
  exitedAt.set(pid, at);
  if (holder === undefined) return { event: { type: "exit", key, pid, exitCode: null, at }, created: null };
  const code = exitCode(holder.handle);
  closeProcess(holder.handle);
  return { event: { type: "exit", key, pid, exitCode: code, at }, created: holder.created };
}

/** This function forgets the exits that are too old for `reuseMs`. */
function forgetExits(now: number): void {
  for (const [pid, at] of exitedAt) if (now - at >= START_LOG_REUSE_MS) exitedAt.delete(pid);
}

/** The writer of the start log, and the reason when it stopped. */
interface Log {
  writer: StartLogWriter | null;
  failure: string | null;
  last: StartLogStats | null;
}

/** This function opens the start log. An error gives no writer and its reason. */
function openLog(path: string | null): Log {
  if (path === null) return { writer: null, failure: null, last: null };
  try {
    return { writer: new StartLogWriter(path), failure: null, last: null };
  } catch (error) {
    return { writer: null, failure: `the start log did not open: ${error instanceof Error ? error.message : String(error)}`, last: null };
  }
}

/** This function runs one step of the log: a write, a copy of the WAL or a prune. An error closes the writer and keeps its reason. */
function logStep(log: Log, step: (writer: StartLogWriter) => void, what: string): void {
  const writer = log.writer;
  if (writer === null) return;
  try {
    step(writer);
  } catch (error) {
    log.last = writer.stats();
    log.failure = `the start log stopped at a ${what}: ${error instanceof Error ? error.message : String(error)}`;
    log.writer = null;
    try {
      writer.close();
    } catch {
      // The file can be broken. The reason above is the first error.
    }
  }
}

/** This function gives the facts of the log for a batch, or `undefined` for no log. */
function logStats(log: Log): StartLogStats | undefined {
  if (log.writer !== null) return log.writer.stats();
  if (log.last !== null) return { ...log.last, failure: log.failure };
  if (log.failure === null) return undefined;
  return { path: data.logPath ?? "", starts: 0, withCommand: 0, withCreated: 0, adopted: 0, exits: 0, commits: 0, writeMs: 0, slowestWriteMs: 0, slowestLagMs: 0, checkpoints: 0, slowestCheckpointMs: 0, slowSteps: 0, lagSpread: null, writeSpread: null, failure: log.failure };
}

function run(): void {
  const port = parentPort;
  if (port === null) return;
  const log = openLog(data.logPath);
  let batch: TraceEvent[] = [];
  let postedAt = Date.now();
  let starts: StartRow[] = [];
  let exits: ExitRow[] = [];
  let owners: StartOwner[] = [];
  let removals: RemovalStart[] = [];
  const pace = new StartLogPace(
    {
      commit: () => {
        const rows = { starts, exits, owners };
        starts = [];
        exits = [];
        owners = [];
        logStep(log, (writer) => writer.write(rows.starts, rows.exits, rows.owners), "write");
      },
      checkpoint: () => logStep(log, (writer) => writer.checkpoint(), "checkpoint"),
      prune: () => {
        logStep(log, (writer) => writer.prune(START_LOG_PRUNE_ROWS), "prune");
        return log.writer?.pruneLeft ?? false;
      },
    },
    { writeEveryMs: data.writeEveryMs, checkpointEveryMs: START_LOG_CHECKPOINT_EVERY_MS, pruneEveryMs: START_LOG_PRUNE_EVERY_MS, adoptMs: START_LOG_ADOPT_MS },
  );
  const opened = logStats(log);
  port.postMessage({ events: [], cpuMs: cpuMs(), ...(opened === undefined ? {} : { log: opened }) } satisfies TraceBatch);
  for (;;) {
    const ok = dequeue(data.port, entries, ENTRIES, removed, pace.waitMs(data.postEveryMs), 0) !== 0;
    const at = Date.now();
    let stop = !ok && lastError() !== WAIT_TIMEOUT;
    // The first pass opens each new process of the packet set, before a process ends (H213). The second pass reads the facts.
    for (let index = 0; ok && index < (removed[0] ?? 0); index++) {
      const pid = Number(view.getBigUint64(index * ENTRY_SIZE + 8, true));
      const message = view.getUint32(index * ENTRY_SIZE + 24, true);
      if (message === MESSAGE_NEW_PROCESS && Number(view.getBigUint64(index * ENTRY_SIZE, true)) !== data.stopKey && !earlyHandles.has(pid)) earlyHandles.set(pid, open(pid));
    }
    for (let index = 0; ok && index < (removed[0] ?? 0); index++) {
      const key = Number(view.getBigUint64(index * ENTRY_SIZE, true));
      const pid = Number(view.getBigUint64(index * ENTRY_SIZE + 8, true));
      const message = view.getUint32(index * ENTRY_SIZE + 24, true);
      if (key === data.stopKey) stop = true;
      else if (message === MESSAGE_NEW_PROCESS) {
        const read = started(key, pid, at, log.writer !== null);
        batch.push(read.event);
        if (read.removal !== null) removals.push(read.removal);
        if (read.row !== null) {
          starts.push(read.row);
          pace.row(at, read.row.created === null ? null : filetimeMs(read.row.created));
        }
      } else if (message === MESSAGE_EXIT_PROCESS || message === MESSAGE_ABNORMAL_EXIT_PROCESS) {
        const end = ended(key, pid, at);
        batch.push(end.event);
        if (log.writer !== null && end.event.type === "exit") {
          exits.push({ at, key, pid, exitCode: end.event.exitCode, created: end.created });
          pace.row(at);
        }
      } else if (message === MESSAGE_ACTIVE_PROCESS_ZERO) batch.push({ type: "empty", key, at });
      // The facts of one process can take some milliseconds, so the first rows of a large set do not wait for the last ones.
      // A removal does not wait for a commit.
      if (removals.length === 0) pace.poll();
    }
    // git can delete the tree in some milliseconds, so a removal does not wait for the commit or for the next batch.
    if (removals.length > 0) {
      port.postMessage({ events: batch, removals, cpuMs: cpuMs() } satisfies TraceBatch);
      batch = [];
      removals = [];
    }
    // The owners come after the events of their starts. An owner of a row that is not written yet waits for the row in the writer.
    const ownerPort = data.owners;
    for (let message = ownerPort && receiveMessageOnPort(ownerPort); ownerPort !== undefined && message !== undefined; message = receiveMessageOnPort(ownerPort)) {
      if (log.writer === null) continue;
      for (const owner of message.message as readonly StartOwner[]) owners.push(owner);
      if (owners.length > 0) pace.row(at);
    }
    // A copy of the WAL and a prune come after the commit, so their time does not delay the rows of the commit (H199).
    pace.turn(stop);
    if (stop || at - postedAt >= data.postEveryMs) {
      forgetExits(at);
      const stats = logStats(log);
      port.postMessage({ events: batch, cpuMs: cpuMs(), stopped: stop, ...(stats === undefined ? {} : { log: stats }) } satisfies TraceBatch);
      batch = [];
      postedAt = at;
    }
    if (stop) break;
  }
  for (const holder of held.values()) closeProcess(holder.handle);
  held.clear();
  for (const { handle } of earlyHandles.values()) if (handle !== 0) closeProcess(handle);
  earlyHandles.clear();
  log.writer?.close();
  data.owners?.close();
}

run();
