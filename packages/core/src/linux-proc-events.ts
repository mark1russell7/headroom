/**
 * The process events of the Linux kernel (H285). The module has the parser of the messages of the process connector. Its
 * tree turns them into the events of the start trace. It has no socket and no file, so the tests give it fixture events.
 *
 * - The kernel sends an event for each fork, exec and exit of each task on the computer. A thread is a task too, so the
 *   tree keeps only a task whose ID is the ID of its process.
 * - A fork makes a process with the name of its parent. Its exec then gives the name of the program. So the tree holds a
 *   start until the exec, the exit, or `EXEC_WAIT_MS`.
 */

import { hasCommandLabel, isGitProgram } from "./git-callers.ts";
import type { TraceEvent } from "./trace.ts";

/** One event of the kernel. The names are the ones of `linux/cn_proc.h`. An ID of a process is a `tgid`. */
export type ProcEvent =
  /** The answer of the kernel to a listener. `ack` is the number of its request plus 1. `error` is 0 or an error number, for example 1 for `EPERM`. */
  | { readonly type: "ack"; readonly ack: number; readonly error: number }
  | { readonly type: "fork"; readonly ppid: number; readonly task: number; readonly pid: number }
  | { readonly type: "exec"; readonly pid: number }
  /** `status` is the wait status of the kernel: the exit code in the high byte, and the signal in the low 7 bits. */
  | { readonly type: "exit"; readonly task: number; readonly pid: number; readonly status: number };

// A message has nlmsghdr (16 bytes), cn_msg (20 bytes) and proc_event: what at 0, the processor at 4, the time at 8 and the data at 16.
const HEADER = 16;
const ACK_AT = HEADER + 12;
const EVENT_AT = HEADER + 20;
const DATA_AT = EVENT_AT + 16;
const PROC_EVENT_NONE = 0;
const PROC_EVENT_FORK = 1;
const PROC_EVENT_EXEC = 2;
const PROC_EVENT_EXIT = 0x8000_0000;

/** The size of a message that asks for the events: the two headers and one operation. */
const REQUEST_SIZE = EVENT_AT + 4;

/** This function gives the message that starts (`listen`) or ends the events for this socket. The answer has `ack + 1`. */
export function procRequest(operation: "listen" | "ignore", ack: number): Uint8Array {
  const bytes = new Uint8Array(REQUEST_SIZE);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, REQUEST_SIZE, true);
  view.setUint16(4, 3, true); // NLMSG_DONE
  view.setUint32(HEADER, 1, true); // CN_IDX_PROC
  view.setUint32(HEADER + 4, 1, true); // CN_VAL_PROC
  view.setUint32(ACK_AT, ack, true);
  view.setUint16(HEADER + 16, 4, true);
  view.setUint32(EVENT_AT, operation === "listen" ? 1 : 2, true);
  return bytes;
}

/** This function reads one message of `length` bytes. An event that the trace does not use gives `null`. */
export function parseProcEvent(view: DataView, length: number): ProcEvent | null {
  if (length < DATA_AT + 4) return null;
  const at = (index: number): number => view.getUint32(DATA_AT + index * 4, true);
  switch (view.getUint32(EVENT_AT, true)) {
    case PROC_EVENT_NONE:
      return { type: "ack", ack: view.getUint32(ACK_AT, true), error: at(0) };
    case PROC_EVENT_FORK:
      return length < DATA_AT + 16 ? null : { type: "fork", ppid: at(1), task: at(2), pid: at(3) };
    case PROC_EVENT_EXEC:
      return length < DATA_AT + 8 ? null : { type: "exec", pid: at(1) };
    case PROC_EVENT_EXIT:
      return length < DATA_AT + 12 ? null : { type: "exit", task: at(0), pid: at(1), status: at(2) };
    default:
      return null;
  }
}

/** This function gives the exit code of a wait status. A signal gives 128 and its number, as a shell does. */
export function exitCodeOf(status: number): number {
  const signal = status & 0x7f;
  return signal === 0 ? (status >> 8) & 0xff : 128 + signal;
}

/** The name and the start of a live process, from `/proc/<pid>/stat`. */
export interface ProcFacts {
  readonly name: string;
  /** The start in ms since the epoch, or `null` when the computer gives no start time. */
  readonly created: number | null;
  /** True for a zombie: the process ended, and its parent did not take the exit status yet. */
  readonly ended: boolean;
}

/** The longest time that a start waits for its exec. A process that does not exec, for example a worker, then gets the name of its parent. */
export const EXEC_WAIT_MS = 200;

/** A live process in the tree. */
interface Node {
  readonly key: number;
  name: string | null;
  created: number | null;
  /** The parent and the time of a start that waits for its exec, or `null` when its event is out. */
  waits: { readonly ppid: number; readonly at: number } | null;
}

/**
 * The live processes under the covered roots. A child of a process in the tree joins it with the key of its parent. Each
 * function gives its trace events to `emit`, the oldest first.
 */
export class ProcTree {
  readonly #facts: (pid: number) => ProcFacts | null;
  readonly #emit: (event: TraceEvent) => void;
  readonly #command: (pid: number, name: string) => string | null;
  readonly #nodes = new Map<number, Node>();
  /** The live processes of each key. The last exit of a key gives the event `empty`. */
  readonly #counts = new Map<number, number>();
  /** The processes whose start waits for an exec, the oldest first. */
  readonly #waiting = new Set<number>();
  #starts = 0;

  /** `command` gives the label of the command line of a live process with a name that `hasCommandLabel` takes. */
  constructor(facts: (pid: number) => ProcFacts | null, emit: (event: TraceEvent) => void, command: (pid: number, name: string) => string | null = () => null) {
    this.#facts = facts;
    this.#emit = emit;
    this.#command = command;
  }

  /** The process starts of the computer that the tree saw, also outside the roots. A thread is no start. */
  get starts(): number {
    return this.#starts;
  }

  /** This function puts a live process in the tree as the root of `key`. An ended process gives `empty` at once. */
  cover(key: number, pid: number, at: number): void {
    const facts = this.#facts(pid);
    const live = facts !== null && !facts.ended;
    if (this.#nodes.has(pid)) this.#remove(pid, null, at, live);
    if (!live) this.#emit({ type: "empty", key, at });
    else this.#join(pid, { key, name: facts.name, created: facts.created, waits: null });
  }

  /** This function adds one event of the kernel. */
  add(event: ProcEvent, at: number): void {
    if (event.type === "fork") {
      if (event.task !== event.pid) return;
      this.#starts += 1;
      // The exit of the old process with this ID was lost.
      if (this.#nodes.has(event.pid)) this.#remove(event.pid, null, at);
      const parent = this.#nodes.get(event.ppid);
      if (parent === undefined) return;
      this.#join(event.pid, { key: parent.key, name: null, created: null, waits: { ppid: event.ppid, at } });
      this.#waiting.add(event.pid);
    } else if (event.type === "exec") {
      if (this.#nodes.get(event.pid)?.waits === null) this.#exec(event.pid, at);
      else this.#start(event.pid, true);
    }
    else if (event.type === "exit" && event.task === event.pid) this.#remove(event.pid, exitCodeOf(event.status), at);
  }

  /** This function gives the starts that waited `EXEC_WAIT_MS` for an exec. */
  flush(now: number): void {
    for (const pid of this.#waiting) {
      if (now - (this.#nodes.get(pid)?.waits?.at ?? 0) < EXEC_WAIT_MS) return;
      this.#start(pid, false);
    }
  }

  /** This function removes each process that ended or changed while the kernel dropped events. Its exit code is `null`. */
  resync(at: number): void {
    for (const [pid, node] of [...this.#nodes]) {
      const facts = this.#facts(pid);
      if (facts === null || facts.ended || (node.created !== null && facts.created !== null && facts.created !== node.created)) this.#remove(pid, null, at);
    }
  }

  #join(pid: number, node: Node): void {
    this.#nodes.set(pid, node);
    this.#counts.set(node.key, (this.#counts.get(node.key) ?? 0) + 1);
  }

  /** This function gives the event of a start that waits. After an exec, only a read of the process gives its name. */
  #start(pid: number, exec: boolean): void {
    const node = this.#nodes.get(pid);
    if (node === undefined || node.waits === null) return;
    const { ppid, at } = node.waits;
    node.waits = null;
    this.#waiting.delete(pid);
    const facts = this.#facts(pid);
    node.name = facts?.name ?? (exec ? null : (this.#nodes.get(ppid)?.name ?? null));
    node.created = facts?.created ?? null;
    const command = exec ? this.#labelOf(pid, node.name) : null;
    this.#emit({ type: "start", key: node.key, pid, ppid, name: node.name, at, created: node.created, ...(command === null ? {} : { command }) });
  }

  /**
   * This function gives the event of a second exec, for a program with a label. A script with `#!/usr/bin/env node` and a
   * shell with `exec node` become a Node program in this way, and `sh -c "git log"` becomes git. The start keeps its name,
   * so the counts of the sources stay.
   */
  #exec(pid: number, at: number): void {
    const node = this.#nodes.get(pid);
    const name = this.#facts(pid)?.name ?? null;
    if (node === undefined || name === null) return;
    const command = this.#labelOf(pid, name) ?? (isGitProgram(name) ? name : null);
    if (command !== null) this.#emit({ type: "exec", key: node.key, pid, name, command, at });
  }

  #labelOf(pid: number, name: string | null): string | null {
    return name !== null && hasCommandLabel(name) ? this.#command(pid, name) : null;
  }

  #remove(pid: number, exitCode: number | null, at: number, moved = false): void {
    this.#start(pid, false);
    const node = this.#nodes.get(pid);
    if (node === undefined) return;
    this.#nodes.delete(pid);
    if (!moved) this.#emit({ type: "exit", key: node.key, pid, exitCode, at });
    const left = (this.#counts.get(node.key) ?? 1) - 1;
    if (left > 0) this.#counts.set(node.key, left);
    else {
      this.#counts.delete(node.key);
      this.#emit({ type: "empty", key: node.key, at });
    }
  }
}
