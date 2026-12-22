/**
 * The readers that nobody waits for.
 *
 * A search program (`grep`, `find`, `rg`) can run after its parent ends. It reads the disk, fills the file cache and
 * holds memory, and no session knows that the process is its process. A reader with a parent can do the same when it
 * walks a very large folder.
 *
 * - An orphan reader is a reader whose parent is proven gone for `ORPHAN_READER_MIN_MS`.
 * - A heavy reader reads more than a limit in each of the last `HEAVY_READER_MINUTES` minutes.
 *
 * The owner comes from the record of the process. When the parent ended before the first read, the record has no session.
 * Then the owner comes from the log of the process starts (`StartSessions`).
 */

import { existsSync } from "node:fs";
import { spanText } from "./forecast.ts";
import { commandText, type ProcessRecord } from "./orphans.ts";
import { isOrphan, processKey, programName, sameStart } from "./owners.ts";
import { READER_PROGRAMS, REAP_COMMAND_MAX } from "./reap.ts";
import { openStartLog, sessionOfStart } from "./start-log.ts";
import type { ProcessInfo, SessionInfo } from "./types.ts";
import { diskSize } from "./units.ts";

/** The programs that read many files: the reader class of the reap, and the other search and walk programs. */
export const FILE_READERS: ReadonlySet<string> = new Set([...READER_PROGRAMS, "egrep", "fgrep", "ag", "ack", "find", "fd", "fdfind", "du", "awk", "gawk"]);
/** The time, in ms, for which the parent of a reader is gone before the reader gets a notice. A short reader ends before. */
export const ORPHAN_READER_MIN_MS = 60_000;
/** The minutes in a row above the read limit that make a heavy reader. */
export const HEAVY_READER_MINUTES = 5;
/** The most readers with a notice at one time. The readers that read the most come first. */
export const FLAGGED_READERS_MAX = 10;
/** The time, in ms, after which a process with no session in the log gets a second search. */
const SEARCH_AGAIN_MS = 10 * 60_000;
const MINUTE_MS = 60_000;
const MB = 1024 * 1024;

/** The rule that a reader met: its parent ended, or it reads above the limit. An orphan above the limit has the rule `orphan`. */
export type ReaderRule = "orphan" | "rate";

/** One reader with a notice. */
export interface FlaggedReader {
  /** The process ID and the start (`processKey`). */
  readonly key: string;
  readonly pid: number;
  readonly name: string;
  readonly rule: ReaderRule;
  /** The time since the first read with no parent, in ms, or `null` when the parent runs. */
  readonly orphanMs: number | null;
  /** The reads of the last full minute, in MB each minute, or `null` before one full minute. */
  readonly mbPerMin: number | null;
  readonly privateMb: number;
  /** The session that started the process, or `null` when no record and no log names one. */
  readonly session: string | null;
  readonly command: string | null;
}

/** The count of the readers with a notice, for the metrics. */
export interface FlaggedReaderCount {
  /** The current readers with a notice, by rule. */
  readonly now: Readonly<Record<ReaderRule, number>>;
  /** The readers that got a notice since the start of the daemon, by rule. */
  readonly total: Readonly<Record<ReaderRule, number>>;
}

interface Watch {
  /** The first read with no parent, or `null` while the parent runs. */
  orphanSince: number | null;
  /** The start of the open minute and the total bytes at that time. */
  from: number;
  bytes: number | null;
  /** The full minutes in a row above the limit. */
  above: number;
  mbPerMin: number | null;
}

/** This function tells if a program reads many files: grep, find, rg and the same class. */
export function isFileReader(name: string): boolean {
  return FILE_READERS.has(programName(name));
}

/**
 * The tracker of the readers. The engine gives it each read of the processes. It keeps the first read with no parent and
 * the read rate of each reader, and it forgets a reader that ended.
 */
export class ReaderWatch {
  readonly #watches = new Map<string, Watch>();

  /**
   * This function gives the readers that meet a rule at one read, at most `FLAGGED_READERS_MAX`. `limitMb` is the limit of
   * the reads in MB each minute, and 0 turns that rule off. The processes of `kept` get no notice: the clients of headroom.
   */
  observe(
    now: number,
    processes: readonly ProcessInfo[],
    recordOf: (info: ProcessInfo) => ProcessRecord | undefined,
    limitMb: number,
    kept: ReadonlySet<number> = new Set(),
  ): FlaggedReader[] {
    const live = new Set<string>();
    const flagged: FlaggedReader[] = [];
    let byPid: ReadonlyMap<number, ProcessInfo> | null = null;
    for (const info of processes) {
      if (info.pid === 0 || kept.has(info.pid) || !isFileReader(info.name)) continue;
      const key = processKey(info);
      live.add(key);
      byPid ??= new Map(processes.map((each) => [each.pid, each]));
      const watch = this.#watches.get(key) ?? { orphanSince: null, from: now, bytes: null, above: 0, mbPerMin: null };
      this.#watches.set(key, watch);
      const record = recordOf(info);
      watch.orphanSince = record !== undefined && isOrphan(info, byPid, record) ? (watch.orphanSince ?? now) : null;
      closeMinute(watch, now, info.readBytes, limitMb);
      const orphan = watch.orphanSince !== null && now - watch.orphanSince >= ORPHAN_READER_MIN_MS;
      if (!orphan && watch.above < HEAVY_READER_MINUTES) continue;
      flagged.push({
        key,
        pid: info.pid,
        name: info.name,
        rule: orphan ? "orphan" : "rate",
        orphanMs: watch.orphanSince === null ? null : now - watch.orphanSince,
        mbPerMin: watch.mbPerMin,
        privateMb: Math.round(info.privateMb),
        session: record?.session ?? null,
        command: record?.command ?? null,
      });
    }
    for (const key of this.#watches.keys()) if (!live.has(key)) this.#watches.delete(key);
    return flagged.sort((a, b) => (b.mbPerMin ?? 0) - (a.mbPerMin ?? 0) || b.privateMb - a.privateMb).slice(0, FLAGGED_READERS_MAX);
  }

  /** This function forgets all the times, for example after a sleep of the computer. */
  clear(): void {
    this.#watches.clear();
  }
}

/** This function closes the open minute of a reader when it is full, and counts the minutes in a row above the limit. */
function closeMinute(watch: Watch, now: number, bytes: number | undefined, limitMb: number): void {
  if (bytes === undefined) return;
  if (watch.bytes === null || bytes < watch.bytes || now < watch.from) {
    watch.from = now;
    watch.bytes = bytes;
    watch.above = 0;
    return;
  }
  const spanMs = now - watch.from;
  if (spanMs < MINUTE_MS) return;
  const mbPerMin = (bytes - watch.bytes) / MB / (spanMs / MINUTE_MS);
  watch.mbPerMin = Math.round(mbPerMin);
  watch.above = limitMb > 0 && mbPerMin >= limitMb ? watch.above + Math.floor(spanMs / MINUTE_MS) : 0;
  watch.from = now;
  watch.bytes = bytes;
}

/** This function gives the text of the notice of a reader. It names the session, so the session can stop its own process. */
export function readerNotice(reader: FlaggedReader): string {
  const rate = reader.mbPerMin === null ? "" : ` It reads ${diskSize(reader.mbPerMin)} each minute.`;
  const what =
    reader.orphanMs === null
      ? `${reader.name} (pid ${reader.pid}) reads above the limit for ${HEAVY_READER_MINUTES} min or more.${rate}`
      : `${reader.name} (pid ${reader.pid}) still runs, and its parent is gone for ${spanText(reader.orphanMs / MINUTE_MS)} or more.${rate}`;
  const memory = ` It holds ${diskSize(reader.privateMb)} of private memory.`;
  const command = reader.command === null ? "" : ` Command: ${commandText(reader.command, REAP_COMMAND_MAX)}.`;
  const owner = reader.session === null ? " No record names its session." : ` The session ${reader.session} started it.`;
  const next = reader.orphanMs === null ? " Stop the search, or give it a smaller folder." : ` Stop it with: headroom reap ${reader.pid}`;
  return `${what}${memory}${command}${owner}${next}`;
}

/**
 * This function gives a record the session that the log of the starts names. The session ID comes from the running session
 * with that name that started at or before the process. Two such sessions prove nothing, so the record then gets no ID.
 */
export function withStartSession(record: ProcessRecord, session: string, sessions: readonly SessionInfo[], processes: readonly ProcessInfo[]): ProcessRecord {
  const byPid = new Map(processes.map((info) => [info.pid, info]));
  const owners = sessions.filter((each) => {
    const info = byPid.get(each.pid);
    return each.name === session && info?.startedAt !== undefined && sameStart(info.startedAt, each.startedAt) && info.startedAt <= record.created + 1;
  });
  const id = owners.length === 1 ? (owners[0]?.sessionId ?? "") : "";
  return { ...record, owner: `session:${session}`, session, sessionId: id === "" ? null : id };
}

/**
 * The sessions of the processes from the log of the starts (`starts.db`). A search reads the file, so the result of each
 * live process stays in the memory. With no log, or a log that does not open, there is no session.
 */
export class StartSessions {
  readonly #path: string | null;
  readonly #found = new Map<string, { readonly at: number; readonly session: string | null }>();

  constructor(path: string | null) {
    this.#path = path;
  }

  /** This function gives the session that started the process of a record, or `null`. */
  sessionOf(now: number, record: Pick<ProcessRecord, "pid" | "created">): string | null {
    if (this.#path === null || record.created <= 0) return null;
    const key = `${record.pid}:${record.created}`;
    const known = this.#found.get(key);
    if (known !== undefined && (known.session !== null || now - known.at < SEARCH_AGAIN_MS)) return known.session;
    const session = searchLog(this.#path, record);
    this.#found.set(key, { at: now, session });
    return session;
  }

  /** This function forgets the processes that ended. */
  keep(processes: readonly ProcessInfo[]): void {
    if (this.#found.size === 0) return;
    const live = new Set(processes.map((info) => processKey(info)));
    for (const key of this.#found.keys()) if (!live.has(key)) this.#found.delete(key);
  }
}

/** This function searches the log one time. The writer can hold the file, or the file can have a fault: then there is no session. */
function searchLog(path: string, record: Pick<ProcessRecord, "pid" | "created">): string | null {
  if (!existsSync(path)) return null;
  try {
    const db = openStartLog(path);
    try {
      return sessionOfStart(db, record.pid, record.created);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}
