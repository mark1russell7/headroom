/**
 * The trace of the process starts (H188): a name and a parent for each start. The sequence numbers of Windows give the
 * exact count of all the starts (H29), but no names. A read of the processes every 10 seconds misses most short processes.
 *
 * - On Linux, the kernel tells each fork, exec and exit (`trace-linux.ts`, H285).
 * - On Windows, the daemon puts each process of the traced owners in a job object of its own, with a completion port. The
 *   children of a process go into its job, so Windows sends a message for each start and each exit in the tree.
 * - A reader thread takes the messages, reads the name and the parent of each new process, and keeps a handle until its
 *   exit. Thus it gets the exit code, also of a process that lives for 10 ms.
 * - This file has the part with no platform: the book that names and counts the starts. `trace-windows.ts` has the jobs.
 * - The jobs have no limit and do not stop their processes. A job of a held kind (the setting `startTraceHold`) refuses
 *   a breakaway, so its children stay in the trace. Each other job lets a child break away, as the restart helper of a service
 *   needs. `headroom run --detach` needs no breakaway (H190).
 * - Windows refuses a job for a protected process and for a process of another user. The book counts the refusals.
 *
 * Each restart of the daemon puts one more job around a live process, because a job keeps the completion port of its first
 * daemon. Windows nests jobs, so the processes go on. The cost is one more job for Windows to update at each start in that
 * tree. The end of this limit: a later step gives the port to the next daemon at the restart.
 *
 * A job with no open handle sends no messages. Thus a daemon that stops with no clean stop leaves no packets in the kernel
 * memory. The measure of 2026-11-16: a job had a closed handle and an open port that nobody read. It got 1 packet for
 * 1,500 starts, and the pool tag "Icp " of the packets did not grow.
 */

import { gitCaller, GitStartCounter, isGitProgram, outermostGit, type GitCallerOf, type GitStarts } from "./git-callers.ts";
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import type { Lease, ProgramStarts } from "./broker.ts";
import type { LeaseRoot } from "./lease-roots.ts";
import { parentOf, sameStart } from "./owners.ts";
import type { RemovalStart } from "./removal-command.ts";
import { START_LOG_SLOW_MS } from "./start-log-limits.ts";
import type { MissReason, StartMisses } from "./start-misses.ts";
import type { StartLogStats, StartOwner } from "./start-log.ts";
import type { Owners } from "./resources.ts";
import { holderOwner, type OwnerStarts, type ProcessStarts } from "./starts.ts";
import type { OwnerKind, ProcessInfo } from "./types.ts";

/** The exit code of a process that did not start: `STATUS_DLL_INIT_FAILED`. Windows gives it when the desktop heap is full. */
export const DLL_INIT_FAILED = 0xc000_0142;

/** One message of the trace. The reader gives them in batches, the oldest first. */
export type TraceEvent =
  /**
   * A process started in the job `key`. The parent and the name are `null` when the process ended before the read.
   * `created` is the start of the process and `parentCreated` the start of the process with the ID `ppid`, in ms since the
   * epoch. Each is `null` or absent when the reader could not read it.
   */
  | {
      readonly type: "start";
      readonly key: number;
      readonly pid: number;
      readonly ppid: number | null;
      readonly name: string | null;
      readonly at: number;
      readonly created?: number | null | undefined;
      readonly parentCreated?: number | null | undefined;
      /** The reason when the reader has no program or no command line of the process. */
      readonly miss?: MissReason | null | undefined;
      /** The label of the command line of a `git` or a `node` (`commandLabel`). Only the trace of Linux gives it. */
      readonly command?: string | null | undefined;
    }
  /**
   * A known process changed its program with no fork, for example a shell script with `exec node`. `name` is the new
   * program. Only the trace of Linux gives it.
   */
  | { readonly type: "exec"; readonly key: number; readonly pid: number; readonly name: string; readonly command: string; readonly at: number }
  /** A process of the job `key` ended. The exit code is `null` when the reader did not hold a handle to the process. */
  | { readonly type: "exit"; readonly key: number; readonly pid: number; readonly exitCode: number | null; readonly at: number }
  /** The last process of the job `key` ended. The job gets no more processes. */
  | { readonly type: "empty"; readonly key: number; readonly at: number };

/** One batch of the reader thread of Windows (`trace-reader.ts`). The last batch has `stopped`. */
export interface TraceBatch {
  /** The facts of the start log (H193), when the reader writes one. */
  readonly log?: StartLogStats | undefined;
  readonly events: readonly TraceEvent[];
  /** Each `git worktree remove` that started. The reader sends a batch with one at once, before git deletes the tree. */
  readonly removals?: readonly RemovalStart[] | undefined;
  /** The processor time of the reader thread since its start, in ms. */
  readonly cpuMs: number;
  readonly stopped?: boolean | undefined;
}

/** The completion key of the packet that stops the reader thread. No job of the trace has it. */
export const TRACE_STOP_KEY = 0;

/** The options of `StartTrace.cover`. */
export interface TraceCoverOptions {
  /**
   * True: the job refuses a breakaway (H191). Thus a child with `CREATE_BREAKAWAY_FROM_JOB` cannot leave it. Git Bash
   * asks for that flag only when the job lets it break away. False or no value: the job lets a child break away.
   */
  readonly hold?: boolean | undefined;
}

/**
 * The platform part of the trace. On Windows it is a set of job objects with one completion port, and on Linux the process
 * events of the kernel. A test gives a fake.
 */
export interface StartTrace {
  /**
   * This function puts a live process in a new job of the trace. Its next children go into the same job. It gives the
   * key of the job, or `null` when Windows refuses the process.
   */
  cover(pid: number, options?: TraceCoverOptions): number | null;
  /**
   * This function changes the limits of the open job `key` (H191): true refuses a breakaway, and false lets a child break away. It
   * gives false when the job is not open or Windows refuses the change. A trace with no such function keeps the limits
   * of each job from its cover.
   */
  limit?(key: number, hold: boolean): boolean;
  /** This function gives the messages that came since its last call, the oldest first. */
  drain(): readonly TraceEvent[];
  /** This function gives the processor time of the reader thread since its start, in ms: the cost of the trace. */
  cpuMs(): number;
  /** This function gives the count of the open jobs of the trace. */
  jobs(): number;
  /** This function gives the reason when the reader stopped with an error, or `null` while it runs. */
  failure(): string | null;
  /** True when the messages have the labels of the command lines (`commandLabel`), so the store counts the git starts. */
  readonly commands?: boolean;
  /** This function stops the reader and closes the handles. The processes go on, and they stay in their jobs. */
  close(): void;
  /** This function gives the times that the system dropped messages of the trace. Only Linux has it (H285). */
  losses?(): number;
  /** This function gives the facts of the start log (H193), or `null` when the trace writes no log. */
  log?(): StartLogStats | null;
  /**
   * This function gives true when the reader reads the messages (H193). The port keeps each message, but the reader reads
   * the name of a new process when it gets the message. A process that ended before that has no name. Thus the engine
   * puts no process in a job before the reader runs. A trace with no such function is ready at its start.
   */
  ready?(): boolean;
  /**
   * This function gives the owners of the starts that the book counted (`TraceBook.add`) to the writer of the start log.
   * The next commit writes each owner on the row of its start (`StartOwner`). A trace with no log keeps no owner. A
   * trace with no such function keeps no owner either.
   */
  own?(owners: readonly StartOwner[]): void;
  /** This function gives the counts of the starts that the trace missed. A trace with no such function does not count them. */
  misses?(): StartMisses;
  /**
   * This function gives the processes of the open job `key` that Windows counted and that have no start message yet. It
   * gives `null` when the job is not open.
   */
  unread?(key: number): number | null;
}

/** The options of the start of a trace. */
export interface StartTraceOptions {
  /** The file of the start log (H193). `null` or no value writes no log. */
  readonly logPath?: string | null | undefined;
  /** The trace calls this function for each `git worktree remove` that starts, at once and not at the next `drain`. */
  readonly onRemoval?: ((start: RemovalStart) => void) | undefined;
}

/** One source of starts: an owner, a parent program and the program that it starts. */
export interface StartSource {
  readonly owner: string;
  readonly kind: OwnerKind;
  /** The name of the parent program, for example `bash.exe`, or `?` when no read had the parent. */
  readonly parent: string;
  /** The name of the program that starts, for example `git.exe`, or `?` when the process ended before the read. */
  readonly name: string;
  /** The starts of the source in one minute, over the window. */
  readonly perMinute: number;
  /** The starts of the source that failed with 0xC0000142, in one minute. */
  readonly failedPerMinute: number;
}

/** The traced starts over the last 10 minutes. `ProcessStarts.traced` gives them. */
export interface TracedStarts {
  /** The traced starts in one minute. */
  readonly perMinute: number;
  /** The traced part of all the starts of the computer, from 0 to 1. It is `null` when the count of all the starts is not exact. */
  readonly coverage: number | null;
  /** The traced starts in one minute that failed with 0xC0000142 (`STATUS_DLL_INIT_FAILED`). */
  readonly failedPerMinute: number;
  /**
   * The sources with the most starts first. The list stops when its sources hold 90 % of the traced starts, at most at
   * `SOURCES_KEPT` sources.
   */
  readonly sources: readonly StartSource[];
  /** The part of the traced starts that `sources` holds, from 0 to 1. */
  readonly named: number;
  /** The time that the rates cover, at most 10 minutes. */
  readonly spanMs: number;
  /** The live processes in the trace. */
  readonly processes: number;
  /** The open jobs of the trace. */
  readonly jobs: number;
  /** The processes that Windows did not put in a job, for example a protected process. */
  readonly refused: number;
  /** The processor time of the reader in one minute, in ms: the cost of the trace itself. */
  readonly cpuMsPerMinute: number;
  /** The reason when the reader stopped with an error, or `null` while it runs. */
  readonly failure: string | null;
  /** The times that the system dropped messages of the trace since its start (H285). It is absent for a system that keeps each message. */
  readonly losses?: number | undefined;
  /** The facts of the start log (H193), or `null` when the trace writes no log. */
  readonly log?: StartLogStats | null | undefined;
  /** The starts that the trace missed since its start, or `null` when the trace does not count them. */
  readonly misses?: StartMisses | null | undefined;
}

/** The owner kinds that the trace follows by default. The programs of Mark (browsers, editors) stay out of it. */
export const TRACED_KINDS: readonly OwnerKind[] = ["session", "mcp", "service", "docker"];
/** The owner kinds that the setting `startTrace` can name. The kernel has no processes to trace. */
export const TRACEABLE_KINDS: readonly OwnerKind[] = ["session", "mcp", "service", "docker", "browser", "editor", "system", "other"];

/**
 * The owner kinds whose jobs refuse a breakaway by default (H191). The Git Bash of a session gives a breakaway to its
 * children when the job lets them break away. Thus such a job loses them. A service keeps the breakaway for its restart
 * helper.
 */
export const TRACE_HOLD_KINDS: readonly OwnerKind[] = ["session"];

/**
 * This function reads a setting of owner kinds: `startTrace` or `startTraceHold` (H191). The value is `off`, or the owner
 * kinds with commas, for example `session,mcp`. No setting, or a value with a kind that is not traceable, gives `fallback`.
 */
export function traceKindsOf(value: string | undefined, fallback: readonly OwnerKind[] = TRACED_KINDS): readonly OwnerKind[] {
  if (value === undefined || value === "") return fallback;
  if (value === "off") return [];
  const kinds = value.split(",").map((each) => each.trim());
  if (!kinds.every((kind) => (TRACEABLE_KINDS as readonly string[]).includes(kind))) return fallback;
  return TRACEABLE_KINDS.filter((kind) => kinds.includes(kind));
}

/**
 * This function gives the stored value of a setting of owner kinds: `off` for no kinds, or the kinds with commas. It
 * refuses a kind that is not traceable.
 */
export function traceKindsText(kinds: readonly string[]): string {
  const bad = kinds.filter((kind) => !(TRACEABLE_KINDS as readonly string[]).includes(kind));
  if (bad.length > 0) throw withErrorKind(new RangeError(`The start trace cannot follow the kind ${bad.join(", ")}. The kinds are ${TRACEABLE_KINDS.join(", ")}.`), "invalid");
  return kinds.length === 0 ? "off" : TRACEABLE_KINDS.filter((kind) => kinds.includes(kind)).join(",");
}
/** The part of the traced starts that the sources of the alert must hold. */
export const NAMED_PART = 0.9;
/** The most sources in `TracedStarts.sources`. */
export const SOURCES_KEPT = 12;
/** The window of the rates. */
export const TRACE_WINDOW_MS: number = 10 * 60_000;
/** A process that started less than this time before a read can still have a start message that did not come. */
export const COVER_AFTER_MS = 5000;
/** The most processes that one read puts in new jobs, so the first read of a busy computer does not take long. */
export const COVERS_PER_READ = 200;

const MINUTE_MS = 60_000;
/** The length of one bucket of counts. */
const BUCKET_MS = 10_000;
/** The separator of the parts of the key of a source. No name of a program or an owner has it. */
const SEPARATOR = "\u0000";

/** The most programs that the book counts for one lease. A new program past this count goes into the row `(other)`. */
export const PROGRAMS_KEPT = 200;
/** The row of the programs that come after `PROGRAMS_KEPT` names. */
export const OTHER_PROGRAMS = "(other)";

/** This function rounds to one decimal. */
const round = (value: number): number => Math.round(value * 10) / 10;

/** A live process in the trace. */
interface Traced {
  readonly owner: string;
  readonly kind: OwnerKind;
  /** The id of the lease of the process, when the process is in a leased job. */
  readonly lease: string | null;
  readonly name: string;
  /** The key of the source of the start, or `null` for a process that the daemon put in a job. Its start is not traced. */
  readonly source: string | null;
  /** The time that the book got the process. */
  readonly at: number;
  /** The start of the process in ms since the epoch, or `null` when no read gave it. */
  readonly created: number | null;
  /** The label of its command line, or `null`. */
  readonly command: string | null;
  /** The label of the outermost git command above the process, or `null` for a program that is not git. */
  readonly git: string | null;
  /** The caller of the process when it is git, or when it becomes git later with no fork. */
  readonly caller: GitCallerOf;
}

/** The counts of one source in one bucket. */
interface Counts {
  starts: number;
  failed: number;
}

/** The facts of the engine that decide the owner of a start. */
export interface TraceContext {
  /** The leases. The holder of a granted lease decides the owner of each start in its job (`holderOwner`). */
  readonly leases: readonly Lease[];
  /** The kind of each owner. */
  readonly kindOf: ReadonlyMap<string, OwnerKind>;
  /** The processes of the last read. They give the name of a parent that is not in the trace. */
  readonly processes: readonly ProcessInfo[];
  /**
   * The roots of the granted leases (`LeaseRoots.observe`), by lease id. With them, only a lease with a root decides the
   * owner of a start. The start of its root must be the start of the parent. Without them, the process ID decides.
   * A root of an ended lease lets the starts from before its end count for it. The trace gives its starts in batches, so
   * the last batch of a job comes after the end of the lease.
   */
  readonly roots?: ReadonlyMap<string, LeaseRoot> | undefined;
}

/** One root: a live process that the daemon put in a job. */
export interface TraceRoot {
  readonly pid: number;
  readonly name: string;
  readonly owner: string;
  readonly kind: OwnerKind;
  /** The id of the lease of the process, or `null`. */
  readonly lease: string | null;
}

/** One process to put in a new job: its root, and its start for a refusal. */
export interface TraceCover {
  readonly root: TraceRoot;
  readonly startedAt: number | undefined;
}

/** The facts of one read for `traceCovers`. */
export interface CoverInput {
  readonly processes: readonly ProcessInfo[];
  readonly owners: Owners;
  readonly leases: readonly Lease[];
  /** The owner kinds of the setting `startTrace`. */
  readonly kinds: readonly OwnerKind[];
  /** The ID of the daemon. The daemon does not trace itself. */
  readonly self: number;
  readonly now: number;
  /** The roots of the granted leases at the read of `processes`, as for `leasesOf`. Without them, the process ID decides. */
  readonly roots?: ReadonlyMap<string, LeaseRoot> | undefined;
}

/**
 * This function gives the processes that a read puts in new jobs. Each is a live process of a traced kind or under a
 * granted lease. It is not in the trace, and Windows did not refuse it. A process must be older than `COVER_AFTER_MS`, because
 * the message of its start in the job of its parent can still come. The leased processes come first, then the oldest, at
 * most `COVERS_PER_READ`. A process of an inner job gets the inner lease, so its starts go to the record of that job.
 */
export function traceCovers(book: TraceBook, input: CoverInput): TraceCover[] {
  if (input.kinds.length === 0) return [];
  const byId = new Map(input.leases.map((lease) => [lease.id, lease]));
  const nearest = nearestLease(input);
  const covers: (TraceCover & { readonly leased: boolean })[] = [];
  for (const info of input.processes) {
    if (info.pid <= 4 || info.pid === input.self || book.covers(info.pid) || book.refused(info.pid, info.startedAt)) continue;
    if (info.startedAt !== undefined && input.now - info.startedAt < COVER_AFTER_MS) continue;
    const leaseId = nearest(info);
    const lease = leaseId === undefined ? undefined : byId.get(leaseId);
    const tree = input.owners.ownerOf.get(info.pid) ?? "other";
    const treeKind = input.owners.kindOf.get(tree) ?? "other";
    if (lease === undefined && !input.kinds.includes(treeKind)) continue;
    const { owner, kind } = lease === undefined ? { owner: tree, kind: treeKind } : holderOwner(lease.holder, input.owners.kindOf);
    covers.push({ root: { pid: info.pid, name: info.name, owner, kind, lease: lease?.id ?? null }, startedAt: info.startedAt, leased: lease !== undefined });
  }
  return covers
    .sort((a, b) => Number(b.leased) - Number(a.leased) || (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.root.pid - b.root.pid)
    .slice(0, COVERS_PER_READ)
    .map(({ root, startedAt }) => ({ root, startedAt }));
}

/**
 * This function gives a function that finds the lease of a process: the lease of the nearest client above it. `leaseOf` gives
 * the outer lease for each process of an inner job, because the memory of the inner job is in the outer lease. A process with
 * the ID of an ended client is not a client, and a process that started after its child is not its parent.
 */
function nearestLease({ leases, owners: { leaseOf }, processes, roots }: CoverInput): (info: ProcessInfo) => string | undefined {
  const byPid = new Map(processes.map((info) => [info.pid, info]));
  const clients = new Map<number, string>();
  for (const lease of leases) {
    if (lease.state !== "granted" || lease.pid === null || !leaseOf.has(lease.pid)) continue;
    if (roots === undefined || roots.get(lease.id)?.pid === lease.pid) clients.set(lease.pid, lease.id);
  }
  return (info) => {
    const outer = leaseOf.get(info.pid);
    let each: ProcessInfo | undefined = info;
    // A set of IDs that are in use again can make a circle, so the count of the processes is the limit.
    for (let steps = 0; outer !== undefined && each !== undefined && leaseOf.has(each.pid) && steps < processes.length; steps++) {
      const lease = clients.get(each.pid);
      if (lease !== undefined) return lease;
      each = parentOf(each, byPid);
    }
    return outer;
  };
}

/**
 * This function tells if a known process with the start `parentStart` is the parent of a start event. The process with
 * the ID of the parent must have the start that the reader read for that ID. Without that read, the parent must start at
 * or before the child. A start that no read gave decides nothing.
 */
function isParentOf(parentStart: number | null, event: { readonly created?: number | null | undefined; readonly parentCreated?: number | null | undefined }): boolean {
  if (parentStart === null) return true;
  const parentCreated = event.parentCreated ?? null;
  if (parentCreated !== null) return sameStart(parentStart, parentCreated);
  const created = event.created ?? null;
  return created === null || parentStart <= created;
}

/** A lease with the start of its root, or `null` when no read gave the start. */
interface LeaseOfRoot {
  readonly lease: Lease;
  readonly startedAt: number | null;
}

/** This function tells if a lease ended before the time `at`. */
function endedBefore(lease: Lease | undefined, at: number): boolean {
  return lease !== undefined && lease.endedAt !== null && lease.endedAt < at;
}

/**
 * This function gives the lease of a root at the time `at`. One process can have more than one lease. The last lease that
 * the process got before that time has the start. An ended lease gets no start from after its end.
 */
function leaseAt(leases: readonly LeaseOfRoot[] | undefined, at: number): LeaseOfRoot | undefined {
  const open = leases?.filter(({ lease }) => !endedBefore(lease, at)).sort((a, b) => (a.lease.grantedAt ?? 0) - (b.lease.grantedAt ?? 0));
  return open?.findLast(({ lease }) => (lease.grantedAt ?? 0) <= at) ?? open?.at(-1);
}

/**
 * The book of the trace. The engine gives it each root that it puts in a job and each batch of messages. It keeps the
 * live processes of the trace and the counts of each source in buckets of 10 seconds over the last 10 minutes.
 */
export class TraceBook {
  readonly #windowMs: number;
  readonly #roots = new Map<number, TraceRoot>();
  readonly #live = new Map<number, Traced>();
  /** The processes that Windows refused, with their start, so a read does not try them again. */
  #refused = new Map<number, number | undefined>();
  readonly #buckets = new Map<number, Map<string, Counts>>();
  readonly #kinds = new Map<string, OwnerKind>();
  /** The starts of each leased job by program, until the lease ends. */
  readonly #programs = new Map<string, Map<string, number>>();
  /** The git starts by caller, until the engine writes them to the store. */
  readonly #git = new GitStartCounter();
  #since: number | null = null;
  #cpu: (readonly [at: number, ms: number])[] = [];

  constructor(windowMs: number = TRACE_WINDOW_MS) {
    this.#windowMs = windowMs;
  }

  /** This function tells if a process is in the trace: a root, or a child of a root. */
  covers(pid: number): boolean {
    return this.#live.has(pid);
  }

  /** This function tells if Windows refused the process with this start before. */
  refused(pid: number, startedAt: number | undefined): boolean {
    return this.#refused.has(pid) && this.#refused.get(pid) === startedAt;
  }

  /** This function keeps a process that Windows refused, so the next reads do not try it again. */
  refuse(pid: number, startedAt: number | undefined): void {
    this.#refused.set(pid, startedAt);
  }

  /** This function gives the roots of the open jobs, by the key of each job. */
  roots(): ReadonlyMap<number, TraceRoot> {
    return this.#roots;
  }

  /**
   * This function adds a root: a live process that the daemon put in the job `key`. Its own start is not a traced start.
   * `startedAt` is the start of the process from the read, when the read has it.
   */
  root(key: number, root: TraceRoot, at: number, startedAt?: number): void {
    this.#roots.set(key, root);
    this.#live.set(root.pid, { owner: root.owner, kind: root.kind, lease: root.lease, name: root.name, source: null, at, created: startedAt ?? null, command: null, git: isGitProgram(root.name) ? root.name : null, caller: gitCaller(null) });
    this.#kinds.set(root.owner, root.kind);
    this.#since ??= at;
  }

  /**
   * This function adds a batch of messages of the trace. It gives the owner of each start that it counted, for the start
   * log (`StartOwner`). A second message for a known process gives no owner.
   */
  add(events: readonly TraceEvent[], context: TraceContext): StartOwner[] {
    const owners: StartOwner[] = [];
    if (events.length === 0) return owners;
    const leases = new Map<number, LeaseOfRoot[]>();
    const byId = new Map<string, Lease>();
    for (const lease of context.leases) {
      byId.set(lease.id, lease);
      if (lease.pid === null || (lease.state !== "granted" && context.roots?.has(lease.id) !== true)) continue;
      const root = context.roots === undefined ? { pid: lease.pid, startedAt: undefined } : context.roots.get(lease.id);
      if (root?.pid === lease.pid) leases.set(lease.pid, [...(leases.get(lease.pid) ?? []), { lease, startedAt: root.startedAt ?? null }]);
    }
    let names: Map<number, string> | null = null;
    const nameOf = (pid: number | null): string => {
      if (pid === null) return "?";
      const traced = this.#live.get(pid);
      if (traced !== undefined) return traced.name;
      names ??= new Map(context.processes.map((info) => [info.pid, info.name]));
      return names.get(pid) ?? "?";
    };
    for (const event of events) {
      if (event.type === "empty") {
        this.#roots.delete(event.key);
        continue;
      }
      if (event.type === "exit") {
        const traced = this.#live.get(event.pid);
        this.#live.delete(event.pid);
        if (traced?.source != null && event.exitCode === DLL_INIT_FAILED) this.#count(traced.source, event.at, "failed");
        continue;
      }
      if (event.type === "exec") {
        const traced = this.#live.get(event.pid);
        if (traced === undefined) continue;
        // A shell that becomes git is one git process. Its start has the name of the shell, so the count comes here.
        const became = traced.git === null && isGitProgram(event.name);
        if (became) this.#git.add(event.at, traced.owner, traced.caller, event.command);
        this.#live.set(event.pid, { ...traced, command: event.command, git: became ? outermostGit(traced.caller, event.command) : traced.git });
        continue;
      }
      // A nested job sends a second message for the same start, and the job of a root sends one for the root. A known
      // process with a different start is an ended process whose exit message did not come: the new process replaces it.
      const created = event.created ?? null;
      const known = this.#live.get(event.pid);
      if (known !== undefined && (known.created === null || created === null || sameStart(known.created, created))) continue;
      const candidate = event.ppid === null ? undefined : this.#live.get(event.ppid);
      const parent = candidate !== undefined && isParentOf(candidate.created, event) ? candidate : undefined;
      const root = this.#roots.get(event.key);
      // The process of `headroom run` is the parent of the job, so a start with that parent is in the lease.
      const rooted = event.ppid === null ? undefined : leaseAt(leases.get(event.ppid), event.at);
      const leased = rooted !== undefined && isParentOf(rooted.startedAt, event) ? rooted.lease : undefined;
      const lease = leased?.id ?? parent?.lease ?? root?.lease ?? null;
      const holder = leased ?? (lease === null ? undefined : byId.get(lease));
      const { owner, kind } =
        holder !== undefined
          ? holderOwner(holder.holder, context.kindOf)
          : { owner: parent?.owner ?? root?.owner ?? "other", kind: parent?.kind ?? root?.kind ?? "other" };
      const name = event.name ?? "?";
      const source = [owner, nameOf(event.ppid), name].join(SEPARATOR);
      this.#kinds.set(owner, kind);
      const command = event.command ?? null;
      const caller = gitCaller(parent ?? null);
      const git = isGitProgram(name) ? outermostGit(caller, command ?? name) : null;
      if (git !== null) this.#git.add(event.at, owner, caller, command ?? name);
      this.#live.set(event.pid, { owner, kind, lease, name, source, at: event.at, created, command, git, caller });
      this.#count(source, event.at, "starts");
      if (lease !== null && !endedBefore(byId.get(lease), event.at)) this.#countProgram(lease, name);
      owners.push({ key: event.key, pid: event.pid, at: event.at, owner, kind });
    }
    return owners;
  }

  /** This function counts one start of a program in a leased job. Each name has its own row. */
  #countProgram(lease: string, name: string): void {
    let counts = this.#programs.get(lease);
    if (counts === undefined) {
      counts = new Map();
      this.#programs.set(lease, counts);
    }
    const key = counts.has(name) || counts.size < PROGRAMS_KEPT ? name : OTHER_PROGRAMS;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  /** This function gives the starts of a leased job by program, as `programsOf`, and forgets them. */
  takePrograms(lease: string): ProgramStarts[] {
    const programs = this.programsOf(lease);
    this.#programs.delete(lease);
    return programs;
  }

  /**
   * This function gives the starts of a leased job by program. The program with the most starts comes first, and equal
   * counts come in the order of the names. A lease with no traced start gives an empty list.
   */
  programsOf(lease: string): ProgramStarts[] {
    const counts = this.#programs.get(lease);
    if (counts === undefined) return [];
    return [...counts].map(([program, starts]) => ({ program, starts })).sort((a, b) => b.starts - a.starts || (a.program < b.program ? -1 : 1));
  }

  /** This function gives the git starts by caller since the last call, and forgets them. */
  takeGitStarts(): GitStarts[] {
    return this.#git.take();
  }

  /** This function forgets the program counts of the leases that this test does not keep. It bounds the memory of the book. */
  keepPrograms(keep: (lease: string) => boolean): void {
    for (const lease of this.#programs.keys()) if (!keep(lease)) this.#programs.delete(lease);
  }

  /** This function adds a read of the processor time of the reader, in ms since its start. */
  cpu(at: number, ms: number): void {
    this.#cpu = [...this.#cpu.filter((point) => point[0] > at - this.#windowMs), [at, ms]];
  }

  /**
   * This function removes the processes that a read of all the processes does not have, and that came before the
   * read. Their exit message did not come. A process of the read with the same ID and a different start is a new
   * process, so the old one goes too. It also forgets the refusals of the ended processes.
   */
  prune(processes: readonly ProcessInfo[], readAt: number): void {
    const alive = new Map(processes.map((info) => [info.pid, info.startedAt]));
    for (const [pid, traced] of this.#live) {
      if (traced.at >= readAt - COVER_AFTER_MS) continue;
      const start = alive.get(pid);
      const reused = start !== undefined && traced.created !== null && !sameStart(start, traced.created);
      if (!alive.has(pid) || reused) this.#live.delete(pid);
    }
    this.#refused = new Map([...this.#refused].filter(([pid, startedAt]) => alive.has(pid) && alive.get(pid) === startedAt));
    for (const at of this.#buckets.keys()) if (at + BUCKET_MS <= readAt - this.#windowMs) this.#buckets.delete(at);
  }

  /** This function marks a gap after a sleep of the computer (H30). The rates start again at the wake. */
  gap(at: number): void {
    this.#buckets.clear();
    this.#cpu = [];
    if (this.#since !== null) this.#since = at;
  }

  /**
   * This function gives the traced starts over the window. `allPerMinute` is the rate of all the starts of the computer
   * over the same span, or `null` when it is not exact. It gives `null` before the first root, unless the trace failed.
   */
  summary(now: number, trace: { readonly jobs: number; readonly failure: string | null; readonly losses?: number | undefined; readonly log?: StartLogStats | null | undefined; readonly misses?: StartMisses | null | undefined }, allPerMinute: (spanMs: number) => number | null): TracedStarts | null {
    const lost = trace.losses === undefined ? {} : { losses: trace.losses };
    if (this.#since === null) {
      if (trace.failure === null) return null;
      return { perMinute: 0, coverage: null, failedPerMinute: 0, sources: [], named: 1, spanMs: 0, processes: 0, jobs: trace.jobs, refused: this.#refused.size, cpuMsPerMinute: 0, failure: trace.failure, ...lost, log: trace.log ?? null, misses: trace.misses ?? null };
    }
    const spanMs = Math.min(this.#windowMs, now - this.#since);
    const rate = (count: number): number => (spanMs > 0 ? (count * MINUTE_MS) / spanMs : 0);
    const sums = new Map<string, Counts>();
    for (const [at, counts] of this.#buckets) {
      if (at + BUCKET_MS <= now - spanMs) continue;
      for (const [source, each] of counts) {
        const sum = sums.get(source) ?? { starts: 0, failed: 0 };
        sum.starts += each.starts;
        sum.failed += each.failed;
        sums.set(source, sum);
      }
    }
    let starts = 0;
    let failed = 0;
    for (const each of sums.values()) {
      starts += each.starts;
      failed += each.failed;
    }
    const ranked = [...sums]
      .map(([source, each]) => {
        const [owner = "other", parent = "?", name = "?"] = source.split(SEPARATOR);
        return { owner, kind: this.#kinds.get(owner) ?? "other", parent, name, starts: each.starts, failed: each.failed };
      })
      .sort((a, b) => b.starts - a.starts || b.failed - a.failed || a.name.localeCompare(b.name));
    const sources: StartSource[] = [];
    let held = 0;
    for (const each of ranked) {
      if (sources.length >= SOURCES_KEPT || (starts > 0 && held >= NAMED_PART * starts)) break;
      if (each.starts === 0 && each.failed === 0) continue;
      held += each.starts;
      sources.push({ owner: each.owner, kind: each.kind, parent: each.parent, name: each.name, perMinute: round(rate(each.starts)), failedPerMinute: round(rate(each.failed)) });
    }
    const all = spanMs > 0 ? allPerMinute(spanMs) : null;
    const perMinute = rate(starts);
    const first = this.#cpu.find((point) => point[0] >= now - spanMs) ?? this.#cpu[0];
    const last = this.#cpu.at(-1);
    const cpuMsPerMinute = first !== undefined && last !== undefined && last[0] > first[0] ? ((last[1] - first[1]) * MINUTE_MS) / (last[0] - first[0]) : 0;
    return {
      perMinute: round(perMinute),
      coverage: all === null || all <= 0 ? null : Math.min(1, Math.round((perMinute / all) * 1000) / 1000),
      failedPerMinute: round(rate(failed)),
      sources,
      named: starts > 0 ? Math.round((held / starts) * 1000) / 1000 : 1,
      spanMs,
      processes: this.#live.size,
      jobs: trace.jobs,
      refused: this.#refused.size,
      cpuMsPerMinute: round(cpuMsPerMinute),
      failure: trace.failure,
      ...lost,
      log: trace.log ?? null,
      misses: trace.misses ?? null,
    };
  }

  #count(source: string, at: number, field: keyof Counts): void {
    const bucket = Math.floor(at / BUCKET_MS) * BUCKET_MS;
    let counts = this.#buckets.get(bucket);
    if (counts === undefined) {
      counts = new Map();
      this.#buckets.set(bucket, counts);
    }
    const each = counts.get(source) ?? { starts: 0, failed: 0 };
    each[field] += 1;
    counts.set(source, each);
  }
}

/**
 * This function adds the traced starts to the starts of the tracker. A traced owner gets the higher of its two rates.
 * The reason: the trace counts each start of its tree, and the reads find only some of them. An owner that only the trace has
 * joins the list.
 */
export function withTrace(starts: ProcessStarts, traced: TracedStarts | null): ProcessStarts {
  if (traced === null) return starts;
  const tracedOf = new Map<string, { perMinute: number; kind: OwnerKind }>();
  for (const source of traced.sources) {
    const each = tracedOf.get(source.owner) ?? { perMinute: 0, kind: source.kind };
    each.perMinute += source.perMinute;
    tracedOf.set(source.owner, each);
  }
  const owners: OwnerStarts[] = starts.owners.map((owner) => {
    const each = tracedOf.get(owner.owner);
    return each === undefined || each.perMinute <= owner.perMinute ? owner : { ...owner, perMinute: round(each.perMinute) };
  });
  for (const [owner, each] of tracedOf) {
    if (!owners.some((known) => known.owner === owner)) owners.push({ owner, kind: each.kind, perMinute: round(each.perMinute), jobsPerMinute: 0, ownPerMinute: 0 });
  }
  return { ...starts, owners: owners.sort((a, b) => b.perMinute - a.perMinute), traced };
}

/** This function gives the text of one source, for example "session:shop bash.exe > git.exe 410". */
export function sourceText(source: StartSource): string {
  const failed = source.failedPerMinute > 0 ? `, ${Math.round(source.failedPerMinute).toLocaleString("en-US")} failed` : "";
  return `${source.owner} ${source.parent} > ${source.name} ${Math.round(source.perMinute).toLocaleString("en-US")}${failed}`;
}

/** This function gives a part from 0 to 1 as a whole percent, for example 0.934 gives "93 %". */
export function percentText(part: number): string {
  return `${Math.round(part * 100)} %`;
}

/**
 * This function gives the lines of the trace for `headroom status`: the coverage, the failures and the cost, then the
 * sources. It gives `[]` without a trace.
 */
export function traceLines(traced: TracedStarts | null | undefined, limit = 5): string[] {
  if (traced === null || traced === undefined) return [];
  if (traced.spanMs <= 0) return traced.failure === null ? [] : [`Traced starts: none. The trace stopped: ${traced.failure}.`];
  const coverage = traced.coverage === null ? "" : `, ${percentText(traced.coverage)} of all the starts`;
  const failed = traced.failedPerMinute > 0 ? ` ${Math.round(traced.failedPerMinute).toLocaleString("en-US")} a minute failed with 0xC0000142.` : "";
  const cost = `The trace used ${traced.cpuMsPerMinute.toLocaleString("en-US")} ms of processor time a minute, with ${traced.jobs} jobs and ${traced.processes} live processes.`;
  const lost = (traced.losses ?? 0) > 0 ? ` The kernel dropped events ${(traced.losses ?? 0).toLocaleString("en-US")} times, so the count is too low.` : "";
  const stopped = traced.failure === null ? "" : ` The trace stopped: ${traced.failure}.`;
  const lines = [`Traced starts: ${Math.round(traced.perMinute).toLocaleString("en-US")} a minute${coverage}.${failed} ${cost}${lost}${stopped}`];
  const shown = traced.sources.slice(0, limit);
  if (shown.length > 0) lines.push(`  Most: ${shown.map(sourceText).join(", ")}.`);
  const missed = missesText(traced.misses);
  if (missed !== null) lines.push(`  ${missed}`);
  const log = startLogText(traced.log);
  if (log !== null) lines.push(`  ${log}`);
  return lines;
}

/** This function writes the line of the starts that the trace missed, or `null` for none. */
export function missesText(misses: StartMisses | null | undefined): string | null {
  if (misses === null || misses === undefined) return null;
  const parts: string[] = [];
  const add = (count: number, text: string): void => {
    if (count > 0) parts.push(`${count.toLocaleString("en-US")} ${text}`);
  };
  add(misses.dropped, "with no message from Windows");
  add(misses.gone, "ended before the read");
  add(misses.refused, "that Windows did not open");
  add(misses.failed, "with a failed read");
  return parts.length === 0 ? null : `Missed starts since the start of the daemon: ${parts.join(", ")}.`;
}

/** This function writes the sentence of the slow steps of the start log (H199), or an empty text for none. */
function slowText(steps: number): string {
  if (steps === 0) return "";
  const what = steps === 1 ? "1 step of the log was slow" : `${steps.toLocaleString("en-US")} steps of the log were slow`;
  return ` ${what} (above ${START_LOG_SLOW_MS} ms): headroom starts --slow gives each one with its cause.`;
}

/** This function writes the line of the start log (H193), or `null` when the trace writes no log. */
export function startLogText(log: StartLogStats | null | undefined): string | null {
  if (log === null || log === undefined) return null;
  if (log.failure !== null) return `Start log: ${log.failure}. ${log.starts.toLocaleString("en-US")} starts are in ${log.path}.`;
  const adoptions = log.adopted === 1 ? "1 process that ran before the trace put it" : `${log.adopted.toLocaleString("en-US")} processes that ran before the trace put them`;
  const adopted = log.adopted > 0 ? ` It also has ${adoptions} in a job.` : "";
  if (log.starts === 0) return `Start log: no start yet, in ${log.path}.${adopted}`;
  const commands = percentText(log.withCommand / log.starts);
  return (
    `Start log: ${log.starts.toLocaleString("en-US")} starts and ${log.exits.toLocaleString("en-US")} exits since the start of the daemon, ${commands} with a command line.${adopted} ` +
    `${lagText(log)} headroom starts --top ranks the starters.` +
    slowText(log.slowSteps)
  );
}

/** This function writes a time in ms with one decimal under 10 ms, and the separators of thousands. */
function spreadMs(ms: number): string {
  return ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms).toLocaleString("en-US")} ms`;
}

/** This function writes the sentence of the lag of the start log: its spread (H199), or only the longest for an older trace. */
function lagText(log: StartLogStats): string {
  const lag = log.lagSpread;
  if (lag === null || lag === undefined) return `The longest time from the creation of a new process to its row on the disk was ${log.slowestLagMs.toLocaleString("en-US")} ms.`;
  const write = log.writeSpread;
  const commits = write === null || write === undefined ? "" : ` A commit took ${spreadMs(write.p50)} at the median, ${spreadMs(write.p99)} at p99 and ${spreadMs(write.max)} at most.`;
  return `The time from the creation of a new process to its row on the disk was ${spreadMs(lag.p50)} at the median, ${spreadMs(lag.p99)} at p99 and ${spreadMs(lag.max)} at most.${commits}`;
}
