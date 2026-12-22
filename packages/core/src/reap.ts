/**
 * The orphans that a session stops (H183).
 *
 * A reader program of a session can stay after its parent ends. One `grep.exe` read the transcript of a session. Its parent
 * ended, and it held 1.5 GB of private memory for 3.5 hours. No session knew that the process was its process.
 *
 * - `headroom reap` lists each process whose parent is proven gone (H182), with its memory, its age, its session and its
 *   command line.
 * - `headroom reap <pid>` stops a process of the session that asks. For a process of another session, it records a request
 *   and shows it as an alert. A process of a session that ended needs the owner of the machine.
 * - The shadow log records each process that the automatic rule matches. A person or the session of the process reads each
 *   case and gives it a verdict.
 * - The automatic rule stops a process only when the setting `reapAuto` is on and the gate is open (`reapGate()`). The
 *   setting is off by default. The gate needs 7 days of the shadow log, a verdict on each case and no wrong case.
 */

import { spanText } from "./forecast.ts";
import { commandText, type ProcessRecord } from "./orphans.ts";
import { isOrphan, processKey, programName, sameStart, type SessionRef } from "./owners.ts";
import type { KeptProgram } from "./reap-kept.ts";
import type { ProcessInfo, SessionInfo } from "./types.ts";
import { diskSize } from "./units.ts";

/** The programs of the reader class (H183): they read files and keep what they read in memory. */
export const READER_PROGRAMS: ReadonlySet<string> = new Set(["grep", "rg", "sort", "findstr", "cat"]);
/** The private memory, in MB, above which a reader is in the shadow log (H183). */
export const SHADOW_MIN_MB = 500;
/** The time, in ms, for which a reader holds more than `SHADOW_MIN_MB` before it is in the shadow log (H183). */
export const SHADOW_MIN_MS: number = 30 * 60_000;
/** The time, in ms, for which the store keeps the rows of the shadow log and of the reap log (H183). */
export const REAP_KEEP_MS: number = 30 * 24 * 3_600_000;
/** The time, in ms, for which the alert of a reap request stays active (H183). The alert ends before when the process ends. */
export const REAP_NOTICE_MS: number = 24 * 3_600_000;
/** The time, in ms, that the shadow log must cover before the automatic rule can stop a process. */
export const REAP_GATE_MS: number = 7 * 24 * 3_600_000;
/** The longest command line in the text of a reap request, in characters (H183). */
export const REAP_COMMAND_MAX = 200;

/**
 * The kind of the standard output of a process (H183). A process that writes to a `file` is a writer. `unknown` means
 * that the sampler cannot read the kind. Windows gives only `file` and `pipe`, and `unknown` for each other kind.
 */
export type StdoutKind = "file" | "pipe" | "terminal" | "null" | "socket" | "unknown";

/** One process whose parent is proven gone, for `headroom reap` (H183). */
export interface ReapCandidate {
  readonly pid: number;
  /** The start of the process from its record, in milliseconds since the epoch, or 0 when the read has no start. */
  readonly created: number;
  readonly name: string;
  readonly privateMb: number;
  /** The time since the start of the process, in ms, or `null` when the read has no start. */
  readonly ageMs: number | null;
  /** The owner from the record, without the label of an orphan. */
  readonly owner: string;
  /** The session from the record (H182), or `null` when no session started the process. */
  readonly session: string | null;
  readonly sessionId: string | null;
  /** The command line from the record, or `null` for a protected process. */
  readonly command: string | null;
}

/** One process with an ended parent that `headroom reap` keeps, because no session can own its program (`reap-kept.ts`). */
export interface ReapRefusal extends ReapCandidate {
  readonly kept: KeptProgram;
}

/** The processes whose parent is proven gone: the cases of `headroom reap`, and the processes that it keeps. */
export interface ReapView {
  readonly cases: readonly ReapCandidate[];
  readonly refusals: readonly ReapRefusal[];
}

/**
 * The verdict of a reader of the shadow log on one case. `right` means that a stop of the process is correct. `wrong` means
 * that a stop does harm, for example because a program still reads the output of the process.
 */
export type ShadowVerdict = "right" | "wrong";

/** One process that the automatic rule matches at one sample (H183). */
export interface ShadowMatch extends ReapCandidate {
  /** The time of the first sample at which the process held more than `SHADOW_MIN_MB`. */
  readonly aboveSince: number;
  readonly stdout: StdoutKind;
}

/** One row of the shadow log (H183): one process over all the samples at which it matched the rule. */
export interface ShadowRow extends Omit<ShadowMatch, "ageMs"> {
  /** The first sample and the last sample at which the process matched the rule. */
  readonly firstAt: number;
  readonly lastAt: number;
  /** The count of the samples at which the process matched the rule. */
  readonly samples: number;
  /** The most private memory of the process at a sample that matched, in MB. */
  readonly peakMb: number;
  /** The verdict on the case, or `null` when nobody read it. */
  readonly verdict: ShadowVerdict | null;
  /** The session that gave the verdict. It is `null` for a person with no session, and for a case with no verdict. */
  readonly verdictBy: string | null;
  readonly verdictAt: number | null;
  /** The time at which the automatic rule stopped the process, or `null`. */
  readonly autoAt: number | null;
}

/** The counts of the shadow log that decide the gate of the automatic rule. */
export interface ShadowTally {
  /** The first match of the oldest case in the log, or `null` for an empty log. */
  readonly firstAt: number | null;
  readonly cases: number;
  readonly right: number;
  readonly wrong: number;
  /** The cases with no verdict that the automatic rule did not stop. */
  readonly unread: number;
}

/** The gate of the automatic rule: open or closed, with its counts and its reason. */
export interface ReapGate extends ShadowTally {
  readonly open: boolean;
  /** The time from the first case to the read of the gate, in ms. */
  readonly spanMs: number;
  /** The time that the log must cover, in ms (`REAP_GATE_MS`). */
  readonly needMs: number;
  readonly reason: string;
}

/**
 * This function decides if the automatic rule can stop a process. The log must have a case, and its first case
 * must be 7 days old. Each case needs a verdict, and no case is wrong. An empty log proves nothing, so it keeps the gate closed.
 *
 * A case that the rule stopped needs no verdict, or the first stop closes the gate. A `wrong` verdict on such a case closes
 * the gate again.
 */
export function reapGate(tally: ShadowTally, now: number): ReapGate {
  const spanMs = tally.firstAt === null ? 0 : Math.max(0, now - tally.firstAt);
  const gate = { ...tally, spanMs, needMs: REAP_GATE_MS };
  const closed = (reason: string): ReapGate => ({ ...gate, open: false, reason });
  if (tally.cases === 0) return closed("the shadow log has no case");
  if (tally.wrong > 0) return closed(`${tally.wrong} ${tally.wrong === 1 ? "case is" : "cases are"} wrong`);
  if (tally.unread > 0) return closed(`${tally.unread} ${tally.unread === 1 ? "case has" : "cases have"} no verdict`);
  if (spanMs < REAP_GATE_MS) return closed(`the first case is ${spanText(spanMs / 60_000)} old, and the gate needs ${spanText(REAP_GATE_MS / 60_000)}`);
  return { ...gate, open: true, reason: `the log covers ${spanText(spanMs / 60_000)}, and no case is wrong or without a verdict` };
}

/** The result of a verdict on a case of the shadow log. */
export interface VerdictResult {
  readonly pid: number;
  /** `not-found`: the log has no case with the ID. `not-yours`: the caller has no right to give this verdict. */
  readonly outcome: "saved" | "not-found" | "not-yours";
  readonly message: string;
  /** The case with its new verdict, or `null` when nothing was saved. */
  readonly row: ShadowRow | null;
  readonly gate: ReapGate;
}

/**
 * This function gives the reason to refuse a verdict, or `null`. A person with no session can read each case. A session can
 * read only the cases of its own processes, and it does not replace the verdict of a person.
 */
export function verdictRefusal(row: ShadowRow, caller: SessionRef | null): string | null {
  if (caller === null) return null;
  if (!ownSession(row, caller)) return `the process belongs to ${row.session === null ? "no session" : `the session ${row.session}`}, not to the session ${caller.name}`;
  return row.verdict !== null && row.verdictBy === null ? "a person gave the verdict on this case, and only a person changes it" : null;
}

/** One result of the automatic rule on one process. */
export interface AutoReapEvent {
  readonly at: number;
  readonly match: ShadowMatch;
  /** `kept`: a guard kept the process. `failed`: the stop gave an error. */
  readonly outcome: "stopped" | "kept" | "failed";
  readonly reason: string;
  /** The start and the end of the call that stops the process, or `null` with no call. */
  readonly call: { readonly from: number; readonly to: number } | null;
}

/** The view of `headroom reap --shadow` (H183). */
export interface ShadowView {
  /** The setting `reapAuto`. The rule stops a process only when the setting is on and the gate is open. */
  readonly auto: boolean;
  readonly gate: ReapGate;
  readonly minMb: number;
  readonly minMs: number;
  readonly readers: readonly string[];
  /**
   * True when the sampler read the kind of the standard output of each row. When it is false, the writer rule did not
   * read the standard output of all the rows. The sampler has no such read, or the read of a row failed (`unknown`).
   */
  readonly stdoutKnown: boolean;
  /** The rows, the newest last match first. */
  readonly rows: readonly ShadowRow[];
}

/**
 * The step of `headroom reap <pid>` (H183):
 *
 * - `stop`: the process belongs to the session that asks.
 * - `ask`: the process belongs to another session that runs. headroom records a request to that session.
 * - `needs-owner`: no running session owns the process. It needs the owner of the machine.
 */
export type ReapStep = "stop" | "ask" | "needs-owner";

/** The action that `headroom reap <pid>` recorded (H183). `auto-stopped` is a stop of the automatic rule. */
export type ReapAction = "stopped" | "asked" | "needs-owner" | "auto-stopped";

/**
 * The result of `headroom reap <pid>` (H183). The outcomes with no action are:
 *
 * - `not-found`: no process has the ID.
 * - `not-orphan`: the parent of the process is not proven gone.
 * - `session`: the process is the process of a session, or a `claude` program. `headroom reap` does not stop a session.
 * - `ended`: the process ended before the stop, or a new process has its ID. The result is also `ended` when headroom
 *   cannot compare the starts of the process. Then it stops nothing.
 * - `failed`: the stop of an own process failed.
 * - `headroom`: the process is the headroom daemon, or the client of an active lease of `headroom run`.
 * - `kept`: the process is a service, a program of the system or a known user app (`reap-kept.ts`).
 * - `wrong-caller`: the request names a session that is not the session of the process that sent it.
 * - `not-proven`: the process belongs to the session that the request names, but headroom cannot prove that session.
 */
export type ReapOutcome = Exclude<ReapAction, "auto-stopped"> | "not-found" | "not-orphan" | "session" | "headroom" | "kept" | "ended" | "failed" | "wrong-caller" | "not-proven";

/** The caller of `headroom reap <pid>`: a session that the connection of the request proves, or the reason of no proof. */
export type CallerProof = { readonly session: SessionRef } | { readonly unproven: string };

/** This function tells if two references name one session. The IDs decide. Without an ID on the two sides, the names decide. */
export function sameSession(a: SessionRef, b: SessionRef): boolean {
  return a.id !== "" && b.id !== "" ? a.id === b.id : a.name === b.name;
}

/** One row of the reap log (H183): a stop, a request to a session, or a process that needs the owner of the machine. */
export interface ReapEntry {
  readonly at: number;
  readonly pid: number;
  readonly created: number;
  readonly name: string;
  readonly session: string | null;
  readonly sessionId: string | null;
  /** The session that asked. It is `null` when the caller is not a session, and for a stop of the automatic rule. */
  readonly by: string | null;
  readonly byId: string | null;
  readonly action: ReapAction;
  readonly privateMb: number;
  readonly command: string | null;
  /** The result: `ok`, the error of a stop, or the text of the request. */
  readonly result: string;
}

/** The result of `resources.reap` (H183). */
export interface ReapResult {
  readonly pid: number;
  readonly outcome: ReapOutcome;
  /** The process, when the daemon has it. */
  readonly process: ReapCandidate | null;
  /** The text for the caller. */
  readonly message: string;
  /** The text of the request to the owner, for `asked` and `needs-owner`. */
  readonly notice: string | null;
  /** The class and the reason of the refusal, for `kept`. */
  readonly kept?: KeptProgram;
}

/**
 * This function tells if a program is a Claude Code program (H183): `claude` or `claude.exe`. `headroom reap` does not
 * list or stop such a process, also when a read of the session files misses its session.
 */
export function isSessionProgram(name: string): boolean {
  return programName(name) === "claude";
}

/** This function tells if a program is of the reader class (H183): grep, rg, sort, findstr or cat. */
export function isReader(name: string): boolean {
  return READER_PROGRAMS.has(programName(name));
}

/**
 * This function tells if a command line names the files of a Claude Code session (H183). Such a file is under
 * `.claude/projects` (a transcript `.jsonl` or its folder), or in a `scratchpad` folder under a `claude` folder. The test
 * ignores the case and the type of slash.
 */
export function namesSessionFiles(command: string): boolean {
  const text = command.replaceAll("\\", "/").toLowerCase();
  return text.includes("/.claude/projects") || /\/claude\/(?:[^/\s"']+\/)*scratchpad(?=$|[/\s"'])/.test(text);
}

/**
 * This function tells if a command line writes its output to a file by an argument (H183): `sort -o <file>` or
 * `sort --output=<file>`. A redirect of the shell is not in the command line. The kind of the standard output shows it.
 */
export function writesFile(command: string): boolean {
  const [program = "", ...args] = command.trim().split(/\s+/);
  if (programName(program) !== "sort") return false;
  return args.some((arg) => arg === "-o" || arg.startsWith("--output") || /^-[a-z]*o/.test(arg));
}

/**
 * This function gives the kind of a standard output from the target of the link `/proc/<pid>/fd/1` on Linux (H183). A path
 * that is not a device is a `file`. An empty text is `unknown`.
 */
export function stdoutKindOf(link: string): StdoutKind {
  if (link.startsWith("pipe:")) return "pipe";
  if (link.startsWith("socket:")) return "socket";
  if (link === "/dev/null") return "null";
  if (link.startsWith("/dev/pts/") || link.startsWith("/dev/tty") || link === "/dev/console") return "terminal";
  if (link.startsWith("/dev/") || !link.startsWith("/")) return "unknown";
  return "file";
}

/** This function gives the candidate of a process and its record (H183). */
export function reapCandidate(info: ProcessInfo, record: ProcessRecord, now: number): ReapCandidate {
  return {
    pid: info.pid,
    created: record.created,
    name: info.name,
    privateMb: Math.round(info.privateMb),
    ageMs: info.startedAt === undefined ? null : Math.max(0, now - info.startedAt),
    owner: record.owner,
    session: record.session,
    sessionId: record.sessionId,
    command: record.command,
  };
}

/**
 * This function lists the processes whose parent is proven gone (H183), the most private memory first. A process with no
 * record is not in the list, because no record proves its owner. By default the list has only the processes of a session.
 * `all` also lists the orphans that no session started. The processes of `sessionPids` and a `claude` program are not in
 * the list. The engine gives the processes of the sessions, the daemon and the clients of the active leases.
 *
 * `keptOf` gives the refusal of a service, a program of the system or a known user app. Such a process is no case: it is in
 * the refusals, with its reason.
 */
export function reapView(
  processes: readonly ProcessInfo[],
  recordOf: (info: ProcessInfo) => ProcessRecord | undefined,
  now: number,
  all = false,
  sessionPids: ReadonlySet<number> = new Set(),
  keptOf: (info: ProcessInfo) => KeptProgram | null = () => null,
): ReapView {
  const byPid = new Map(processes.map((info) => [info.pid, info]));
  const children = childIndex(processes);
  const cases: ReapCandidate[] = [];
  const refusals: ReapRefusal[] = [];
  for (const info of processes) {
    if (info.pid === 0 || sessionPids.has(info.pid) || isSessionProgram(info.name)) continue;
    const record = recordOf(info);
    if (record === undefined || !isOrphan(info, byPid, record)) continue;
    if (!all && record.session === null) continue;
    if (hostsKeptIn(children, info, sessionPids)) continue;
    const kept = keptOf(info);
    if (kept === null) cases.push(reapCandidate(info, record, now));
    else refusals.push({ ...reapCandidate(info, record, now), kept });
  }
  const largest = (a: ReapCandidate, b: ReapCandidate): number => b.privateMb - a.privateMb;
  return { cases: cases.sort(largest), refusals: refusals.sort(largest) };
}

/** This function gives the cases of `reapView()`: the processes that `headroom reap` can take. */
export function reapCandidates(...args: Parameters<typeof reapView>): ReapCandidate[] {
  return [...reapView(...args).cases];
}

/** This function gives the children of each process ID of a read. */
function childIndex(processes: readonly ProcessInfo[]): ReadonlyMap<number, readonly ProcessInfo[]> {
  const children = new Map<number, ProcessInfo[]>();
  for (const info of processes) {
    if (info.pid === 0 || info.pid === info.ppid) continue;
    const list = children.get(info.ppid);
    if (list === undefined) children.set(info.ppid, [info]);
    else list.push(info);
  }
  return children;
}

/** This function walks down from `target` (see `hostsKept()`). */
function hostsKeptIn(children: ReadonlyMap<number, readonly ProcessInfo[]>, target: ProcessInfo, kept: ReadonlySet<number>): boolean {
  const seen = new Set<number>([target.pid]);
  const stack: ProcessInfo[] = [target];
  for (let parent = stack.pop(); parent !== undefined; parent = stack.pop()) {
    for (const child of children.get(parent.pid) ?? []) {
      if (seen.has(child.pid)) continue;
      // A child that started before its parent has a reused parent ID: it is not a child. An unknown start proves no
      // order, so the child counts: a false keep is safe, and a false stop is not.
      if (parent.startedAt !== undefined && child.startedAt !== undefined && child.startedAt + 1 < parent.startedAt) continue;
      seen.add(child.pid);
      if (kept.has(child.pid) || isSessionProgram(child.name)) return true;
      stack.push(child);
    }
  }
  return false;
}

/**
 * This function tells if a process that must stay runs below `target` (H183): a process of `kept` (the sessions, the
 * daemon and the clients of the active leases) or a `claude` program. A stop of `target` can end it: for example, a stop
 * of a terminal closes its consoles and the sessions in them. Thus headroom reap does not stop or list such a process.
 */
export function hostsKept(target: ProcessInfo, processes: readonly ProcessInfo[], kept: ReadonlySet<number>): boolean {
  return hostsKeptIn(childIndex(processes), target, kept);
}

/**
 * This function tells if a process belongs to the session of the caller (H183). When the record has the ID of a session,
 * only the same ID of the caller proves it. When only the caller has an ID, the record does not prove the session. A new
 * session can have the name of a session that ended. Only when neither has an ID, the names decide.
 */
export function ownSession(record: Pick<ProcessRecord, "session" | "sessionId">, caller: SessionRef | null): boolean {
  if (caller === null || record.session === null) return false;
  if (record.sessionId !== null) return caller.id !== "" && record.sessionId === caller.id;
  if (caller.id !== "") return false;
  return caller.name !== "" && record.session === caller.name;
}

/**
 * This function tells if a running session is the session of the caller (H183). When the session has an ID, only the same
 * ID of the caller proves it. Else the names decide.
 */
function isCaller(session: SessionInfo, caller: SessionRef): boolean {
  if (session.sessionId !== "") return caller.id !== "" && session.sessionId === caller.id;
  return caller.name !== "" && session.name === caller.name;
}

/**
 * This function finds the running session of a record (H183). A session runs when its session file names a live process
 * with the same start. An unknown start matches each start.
 *
 * When the record and the session file have an ID, the IDs decide. Otherwise the names decide, and the process of the
 * session must have started at or before the process of the record. A session that started later is a new session with
 * the name of a session that ended. A record or a process with no start cannot prove the order, so it has no session.
 */
export function liveSession(
  record: Pick<ProcessRecord, "session" | "sessionId" | "created">,
  sessions: readonly SessionInfo[],
  processes: readonly ProcessInfo[],
): SessionInfo | undefined {
  if (record.session === null) return undefined;
  const byPid = new Map(processes.map((info) => [info.pid, info]));
  return sessions.find((session) => {
    const info = byPid.get(session.pid);
    if (info === undefined || !sameStart(info.startedAt, session.startedAt)) return false;
    if (record.sessionId !== null && session.sessionId !== "") return session.sessionId === record.sessionId;
    return session.name === record.session && record.created > 0 && info.startedAt !== undefined && info.startedAt <= record.created + 1;
  });
}

/**
 * This function gives the step of `headroom reap <pid>` for a proven orphan (H183). `owner` is the running session of the
 * record (`liveSession()`). Only when that session is the session of the caller, the step is a stop.
 */
export function reapStep(record: Pick<ProcessRecord, "session" | "sessionId">, caller: SessionRef | null, owner: SessionInfo | undefined): ReapStep {
  if (owner === undefined) return "needs-owner";
  // A record with no ID cannot prove its session to a caller with an ID: two running sessions can have one name, and a
  // new session can have the name of a session that ended. Then only the owner of the machine stops the process.
  if (record.sessionId === null && caller !== null && caller.id !== "") return "needs-owner";
  if (caller !== null && isCaller(owner, caller) && ownSession(record, caller)) return "stop";
  return "ask";
}

/**
 * This function gives the text of a reap request (H183). The text has the process, its memory, its age and its command
 * line. Then it has the request to its session or to the owner of the machine.
 */
export function reapNotice(process: ReapCandidate, step: Exclude<ReapStep, "stop">, by: SessionRef | null): string {
  const age = process.ageMs === null ? "" : ` It started ${spanText(process.ageMs / 60_000)} ago.`;
  const command = process.command === null ? "" : ` Command: ${commandText(process.command, REAP_COMMAND_MAX)}.`;
  const what = `${process.name} (pid ${process.pid}) holds ${diskSize(process.privateMb)} of private memory, and its parent ended.${age}${command}`;
  const from = by === null ? "A caller with no session" : `The session ${by.name}`;
  if (step === "ask") return `${what} ${from} asks the session ${process.session ?? ""} to stop it with: headroom reap ${process.pid}`;
  const owner =
    process.session === null
      ? "No session started it"
      : process.sessionId === null
        ? `Its record names the session ${process.session} with no ID, and no session can prove that the process is its own`
        : `Its session ${process.session} does not run`;
  return `${what} ${owner}, so it needs the owner of the machine. ${from} asked for the stop.`;
}

/** This function gives the text of one result of the automatic rule, for its alert and for the log of the daemon. */
export function autoReapText({ match, outcome, reason }: AutoReapEvent): string {
  const what = `${match.name} (pid ${match.pid}) of ${match.session === null ? "no session" : `the session ${match.session}`} held ${diskSize(match.privateMb)} of private memory, and its parent ended.`;
  if (outcome === "stopped") return `${what} The automatic reap stopped it. A wrong stop? headroom reap --wrong ${match.pid} closes the gate of the automatic reap.`;
  return `${what} The automatic reap ${outcome === "kept" ? "kept it" : "did not stop it"}: ${reason}.`;
}

/**
 * The tracker of the shadow log (H183). The engine gives it each read of the processes. It keeps, for each reader above
 * `SHADOW_MIN_MB`, the time of the first read above. A read below the line starts the time again.
 *
 * A process matches the rule when all of these are true:
 *
 * - Its parent is proven gone (H182).
 * - Its program is of the reader class.
 * - Its command line names a transcript or a scratchpad folder of a session.
 * - It held more than `SHADOW_MIN_MB` of private memory for more than `SHADOW_MIN_MS`.
 * - It is not a writer: its standard output is not a file, and no argument names an output file.
 * - Its program is not a service, a program of the system or a known user app (`reap-kept.ts`).
 */
export class ShadowTracker {
  /** The first read above the line of each reader, by `processKey()`. */
  readonly #above = new Map<string, number>();

  /** This function gives the matches of one read of the processes, and forgets the processes below the line. */
  sample(
    now: number,
    processes: readonly ProcessInfo[],
    recordOf: (info: ProcessInfo) => ProcessRecord | undefined,
    stdoutOf: (pid: number) => StdoutKind,
    keptOf: (info: ProcessInfo) => KeptProgram | null = () => null,
  ): ShadowMatch[] {
    const byPid = new Map(processes.map((info) => [info.pid, info]));
    const live = new Set<string>();
    const matches: ShadowMatch[] = [];
    for (const info of processes) {
      if (info.pid === 0 || info.privateMb <= SHADOW_MIN_MB || !isReader(info.name)) continue;
      const key = processKey(info);
      live.add(key);
      const aboveSince = this.#above.get(key) ?? now;
      this.#above.set(key, aboveSince);
      if (now - aboveSince <= SHADOW_MIN_MS) continue;
      const record = recordOf(info);
      if (record === undefined || record.command === null || !isOrphan(info, byPid, record)) continue;
      if (!namesSessionFiles(record.command) || writesFile(record.command)) continue;
      if (keptOf(info) !== null) continue;
      // The sampler reads the kind of the standard output only for a process that matches the other parts of the rule.
      const stdout = stdoutOf(info.pid);
      if (stdout === "file") continue;
      matches.push({ ...reapCandidate(info, record, now), aboveSince, stdout });
    }
    for (const key of this.#above.keys()) if (!live.has(key)) this.#above.delete(key);
    return matches;
  }

  /** This function forgets all the times, for example after a sleep of the computer. */
  clear(): void {
    this.#above.clear();
  }
}
