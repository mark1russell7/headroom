/**
 * The start log (H193): each new process of the start trace and each end, in its own SQLite file with the pragma
 * `synchronous` FULL. A commit is on the disk when it ends, so the rows stay after a bugcheck or a power cut. The reader
 * thread of the trace (`trace-reader.ts`) writes it, at most `START_LOG_WRITE_EVERY_MS` after the creation of the process.
 *
 * - A start row has the pid, the parent and the exact creation time: a FILETIME, to join with a crash dump. It also has
 *   the image, the command line, the command line of the parent and the time since a traced process with the pid ended.
 * - The table `texts` keeps each image and command line once. A row names its texts by id.
 * - Each text gets the redaction of H186 (`redact.ts`) before the file keeps it. Step 2 of the schema redacts the texts
 *   of an older file.
 * - The file has no index of its own. The rows come in the order of time, so a search by time is a binary search on the
 *   rowid. Each index costs writes of pages at each commit.
 * - The log keeps 24 hours of rows, counted back from its newest row. Thus a long stop after a crash does not empty it.
 * - Before a prune deletes the start rows, it adds them to the counts of each UTC day in the table `daily_starts`. The
 *   delete and the counts are in one transaction, so each row counts one time. The table keeps 400 days
 *   (`START_LOG_DAILY_KEEP_DAYS`). `dailyStarts` gives full days: the counts plus the rows that the log still has.
 * - A start row can name its owner: the owner of `headroom status`, for example `session:<name>`, and its owner kind. The
 *   book of the trace in the daemon decides the owner (`TraceBook.add`). The daemon sends it back to the reader thread, and
 *   the next commit writes it on the row (`StartOwner`). The counts of each day keep the owner.
 * - It covers only the processes of the trace: the jobs of the traced owner kinds.
 * - The writer copies the WAL into the file in a step of its own, after a commit (H199). Thus a slow copy does not delay the
 *   rows of a commit, and its time is known. SQLite copies it in a commit only as a last resort, at `BACKSTOP_FRAMES`.
 * - Each step of the writer (a commit, a copy of the WAL or a prune) that takes more than `START_LOG_SLOW_MS` gets a row
 *   in the table `slow_steps` (H199). A commit with a lag above that time gets a row too. The row splits the lag into its
 *   parts, and it keeps the cause that the writer found (`start-log-cause.ts`). The next transaction writes the row, so it
 *   costs no sync of its own.
 * - A prune deletes the old rows in parts of `START_LOG_PRUNE_ROWS` rows (H199). Thus one part is short, and
 *   `start-log-pace.ts` puts the commits of the new rows between the parts.
 * - The writer keeps a histogram of the lag of each new process and one of the time of each commit (H199). Each
 *   `START_LOG_SPREAD_EVERY_MS`, a commit also writes the histograms of the time since the last row of the table
 *   `spreads`. A merge of these rows gives the quantiles of any time, also across restarts of the daemon.
 */

import { createHash } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import {
  addAllToHistogram,
  addToHistogram,
  emptyHistogram,
  histogramQuantile,
  mergeHistograms,
  type Histogram,
  type HistogramBucket,
} from "@mark1russell7/rigor-statistics";
import { migrate, openDatabase, transaction, type Migration } from "@mark1russell7/sqlite";
import { sqliteTrace } from "@mark1russell7/sqlite/otel";
import { redactCommand } from "./redact.ts";
import { commitCause, isSlowCauseKind, type CauseShare, type EarlierStep, type SlowCauseKind, type SlowStepKind, type WorstRow } from "./start-log-cause.ts";
import { START_LOG_LAG_COVER, START_LOG_LAG_P99_MS, START_LOG_SLOW_MS } from "./start-log-limits.ts";
import type { MissReason } from "./start-misses.ts";
import { OwnerStartCounter, type OwnerStartReport } from "./owner-start-budget.ts";
import { commandProgram, imageName, PairCounter, type RankedPair, type WasteFinding } from "./start-pairs.ts";
import type { OwnerKind } from "./types.ts";

export { START_LOG_LAG_COVER, START_LOG_LAG_P99_MS, START_LOG_SLOW_MS };
export type { SlowCauseKind, SlowStepKind };

/** The time that the log keeps, counted back from its newest row. */
export const START_LOG_KEEP_MS = 86_400_000;
/** The days that the table `daily_starts` keeps, counted back from the day of the newest row of the log. */
export const START_LOG_DAILY_KEEP_DAYS = 400;
const DAY_MS = 86_400_000;
/** The longest time from the creation of a process to the start of the commit of its row. The 4 crashes came 251 ms to 525 ms after the creation. */
export const START_LOG_WRITE_EVERY_MS = 100;
/** The time between two prunes of the writer. */
export const START_LOG_PRUNE_EVERY_MS = 600_000;
/**
 * The rows of each table that one part of a prune deletes. The reader thread writes no row during a part. A part can delete
 * more: two times the rows that became old since the part before, and at most `PRUNE_PART_GROWTH` times this number.
 */
export const START_LOG_PRUNE_ROWS = 5_000;
/**
 * The largest growth of a part. Two steps of a slow disk are at most 4 minutes apart, so 40,000 rows are 10,000 rows a minute.
 * That is more than the trace adds. After a sleep of the computer, the rows of hours become old at once, and a part stays short.
 */
const PRUNE_PART_GROWTH = 8;
/** The texts that one part of a prune examines, for each row that the part can delete. A start has at most 4 new texts. */
const PRUNE_TEXTS_PER_ROW = 8;
/** The earlier steps that the writer keeps for the cause of a slow commit. */
const EARLIER_STEPS = 256;
/** The longest time from the exit of a pid to its next start that a start row keeps as `reuseMs`. */
export const START_LOG_REUSE_MS = 60_000;
/**
 * The time that the writer keeps the rowid of a start row in its memory, for its owner (`StartOwner`). The daemon reads
 * the trace at each tick, so an owner comes some seconds after its row. An owner that comes later gets no row.
 */
export const START_LOG_OWNER_WAIT_MS = 600_000;
/** The most start rows whose rowid the writer keeps for their owners. */
const OWNER_ROWS_KEPT = 200_000;
/** The writer writes the time of the use of a text at most once in this time. So a prune keeps the texts of this time more. */
const TOUCH_EVERY_MS = 3_600_000;
/** The most texts in the memory of the writer. */
const CACHED_TEXTS = 20_000;
/** The difference between the epoch of a FILETIME (1601) and the Unix epoch, in units of 100 ns. */
const FILETIME_UNIX = 116_444_736_000_000_000n;
/**
 * A start row whose message comes more than this time after the creation of its process is an adoption. The engine put a
 * process that ran before into a job, for example each live process at the start of the daemon. An adoption is no start,
 * so the counts of starts, the lag and the ranking do not count it. A process that the engine puts in a job less than
 * 1 s after its creation counts as a start: it is a new process.
 */
export const START_LOG_ADOPT_MS = 1_000;
/**
 * The time between two copies of the WAL into the file. The trace writes at most 10 commits a second, of a few pages each.
 * Thus a copy has fewer than 1,000 pages, the point where SQLite copies by default.
 */
export const START_LOG_CHECKPOINT_EVERY_MS = 10_000;
/**
 * The count of pages in the WAL where SQLite copies it in a commit. It is a backstop for a writer that does not copy. The
 * longest pause of the pace (2 minutes, `start-log-pace.ts`) has approximately 1,200 commits of a few pages each.
 */
const BACKSTOP_FRAMES = 20_000;
/** The most slow steps that wait in the memory for the next transaction. An older one goes when a new one comes. */
const PENDING_SLOW = 1_000;
/**
 * The time of the histograms in one row of `spreads` (H199). A commit after this time since the last row writes the next
 * rows. A row of 10 minutes is small, and a bugcheck loses at most the histograms of 10 minutes.
 */
export const START_LOG_SPREAD_EVERY_MS = 600_000;

/**
 * This function gives the SQL test of an adoption over the columns of `starts`. It reads only the stored time and creation
 * time, so it applies to each file, also to the rows of an older version.
 */
function adoptedSql(prefix: "" | "s."): string {
  return `(${prefix}created IS NOT NULL AND ${prefix}at - (${prefix}created - ${FILETIME_UNIX}) / 10000 > ${START_LOG_ADOPT_MS})`;
}

/** A new process, as the reader writes it. */
export interface StartRow {
  /** The time when the reader got the message of the job, in ms since the Unix epoch. */
  readonly at: number;
  /** The key of the job of the trace. */
  readonly key: number;
  readonly pid: number;
  readonly ppid: number | null;
  /** The creation time of the process: a FILETIME, in units of 100 ns since 1601. A crash dump has the same value. */
  readonly created: bigint | null;
  /** The full path of the program. */
  readonly image: string | null;
  readonly command: string | null;
  /** The command line of the parent, when the reader could read it. */
  readonly parentCommand: string | null;
  /** The time from the exit of the last traced process with the same pid to this creation, under `START_LOG_REUSE_MS`. */
  readonly reuseMs: number | null;
  /** The reason when the row has no program or no command line. `null` or no value: the row has them. */
  readonly miss?: MissReason | null | undefined;
}

/** The end of a process, as the reader writes it. */
export interface ExitRow {
  readonly at: number;
  readonly key: number;
  readonly pid: number;
  readonly exitCode: number | null;
  /**
   * The creation time of the process that ended, when the reader held its handle. A process is its pid and its creation
   * time. An exit joins its start by both, also when a new process gets the pid in the same ms.
   */
  readonly created: bigint | null;
}

/**
 * The owner of one traced start, as the book of the daemon decides it (`TraceBook.add`). The daemon sends it to the reader
 * thread, and the writer writes it on the start row. This design has these reasons:
 *
 * - The owner is on the start row, not in a table of job keys. A job key gives only the owner of the root of its job. A
 *   child of `headroom run` in the job of a session goes to the holder of the lease, and only the book knows that.
 * - The book has the one owner rule of the status (`holderOwner` and the process tree). The writer has no second copy of it.
 * - The key, the pid and the time of the message name the row. The reader gives the same three values to the event and to
 *   the row, so the match is exact.
 * - The writer keeps the rowid of each row of the last `START_LOG_OWNER_WAIT_MS` in its memory. An owner finds its row
 *   there, with no search of the file.
 * - Each daemon has a new writer with an empty memory. Thus an owner does not go to a row of an older daemon, also when the
 *   new daemon uses the same job keys again. A row with no owner has the owner "" (not known).
 */
export interface StartOwner {
  /** The key of the job, as in `StartRow.key`. */
  readonly key: number;
  readonly pid: number;
  /** The time of the message of the job, as in `StartRow.at`. */
  readonly at: number;
  /** The owner of `headroom status`: for example `session:client`, or the holder of a lease with no session. */
  readonly owner: string;
  readonly kind: OwnerKind;
}

/** This function gives the key of a start row in the memory of the writer. The key is the job key, the pid and the message time. */
function rowKey(key: number, pid: number, at: number): string {
  return `${key}:${pid}:${at}`;
}

/** The facts of the writer since its start. The trace gives them to the status. */
export interface StartLogStats {
  readonly path: string;
  /** The start rows of new processes that the writer wrote. An adoption does not count. */
  readonly starts: number;
  /** The start rows of new processes with a command line. */
  readonly withCommand: number;
  /** The start rows of new processes with a creation time. */
  readonly withCreated: number;
  /** The start rows of adoptions: processes that ran before the trace put them in a job (`START_LOG_ADOPT_MS`). */
  readonly adopted: number;
  readonly exits: number;
  /** The start rows that got their owner (`StartOwner`). An older trace gives no field. */
  readonly owned?: number;
  readonly commits: number;
  /** The time of all the commits, in ms. */
  readonly writeMs: number;
  /** The longest commit, in ms. */
  readonly slowestWriteMs: number;
  /** The longest time from the creation of a new process to the commit of its row, in ms: what a bugcheck can lose. */
  readonly slowestLagMs: number;
  /** The copies of the WAL into the file. */
  readonly checkpoints: number;
  /** The longest copy of the WAL, in ms. */
  readonly slowestCheckpointMs: number;
  /** The steps with a row in `slow_steps`: each step above `START_LOG_SLOW_MS`, and each commit with a lag above it. */
  readonly slowSteps: number;
  /**
   * The spread of the time from the creation of each new process to the commit of its row, since the start of the writer
   * (H199). `null` before the first new process with a creation time. An older trace gives no field.
   */
  readonly lagSpread?: StartLogSpread | null;
  /** The spread of the time of each commit since the start of the writer (H199). `null` before the first commit. */
  readonly writeSpread?: StartLogSpread | null;
  /** The reason when the writer stopped with an error, or `null` while it writes. */
  readonly failure: string | null;
}

/** The kinds of the histograms of the writer: the lag of each new process, and the time of each commit. */
export type SpreadKind = "lag" | "write";

/**
 * The spread of a histogram (H199), in ms. The quantiles have the relative error of the histogram (1 %), and the
 * nearest-rank rule of rigor-statistics. `max` is exact.
 */
export interface StartLogSpread {
  /** The count of the values. */
  readonly count: number;
  readonly p50: number;
  readonly p99: number;
  readonly max: number;
}

/** This function gives the spread of a histogram, rounded to 0.1 ms, or `null` for an empty histogram. */
export function spreadOf(histogram: Histogram): StartLogSpread | null {
  if (histogram.n === 0) return null;
  const tenth = (value: number): number => Math.round(value * 10) / 10;
  return {
    count: histogram.n,
    p50: tenth(histogramQuantile(histogram, 0.5)),
    p99: tenth(histogramQuantile(histogram, 0.99)),
    max: tenth(histogram.max),
  };
}

/**
 * A slow step of the writer (H199). Each part of the lag of a commit is a column, so the row shows the cause:
 *
 * - `messageLagMs` large: the message of the job came late. The system was slow before the reader got it.
 * - `queuedMs` large: the rows waited in the reader before the commit started, for example after a slow step before.
 * - `ms` large: the commit itself was slow. Many `texts` is a large write. Few is a slow disk.
 */
export interface SlowStep {
  /** The end of the step, in ms since the Unix epoch. */
  readonly at: number;
  readonly kind: SlowStepKind;
  /** The time of the step, in ms. */
  readonly ms: number;
  /** A commit: the start rows that it wrote. A prune: the start rows that it deleted. */
  readonly starts: number | null;
  /** A commit: the exit rows that it wrote. A prune: the exit rows that it deleted. */
  readonly exits: number | null;
  /** A commit: the new texts that it wrote. A prune: the texts that it deleted. */
  readonly texts: number | null;
  /** A copy of the WAL: the pages in the WAL. */
  readonly frames: number | null;
  /** A copy of the WAL: the pages that it copied into the file. */
  readonly checkpointed: number | null;
  /** A commit: the longest time from the creation of a new process to the end of the commit. */
  readonly lagMs: number | null;
  /** A commit: the longest time from the creation of a new process to the message of its job. */
  readonly messageLagMs: number | null;
  /** A commit: the time from the oldest message of its rows to the start of the commit. */
  readonly queuedMs: number | null;
  /** The cause that the writer found at the end of the step. `null` for a row of an older version, or for a cause of a newer one. */
  readonly causeKind: SlowCauseKind | null;
  /** The part of the time that the cause took, in ms. */
  readonly causeMs: number | null;
}

/**
 * The steps of the schema (@mark1russell7/sqlite). The user_version of the file is the count of its steps. Each change
 * of the schema is a new step at the end.
 */
const MIGRATIONS: readonly Migration<DatabaseSync>[] = [
  `CREATE TABLE texts (id INTEGER PRIMARY KEY, hash INTEGER UNIQUE, text TEXT NOT NULL, last INTEGER NOT NULL);
   CREATE TABLE starts (at INTEGER NOT NULL, key INTEGER NOT NULL, pid INTEGER NOT NULL, ppid INTEGER, created INTEGER,
     image INTEGER, command INTEGER, parent_command INTEGER, reuse_ms INTEGER);
   CREATE TABLE exits (at INTEGER NOT NULL, key INTEGER NOT NULL, pid INTEGER NOT NULL, code INTEGER, created INTEGER);`,
  redactTexts,
  `CREATE TABLE slow_steps (at INTEGER NOT NULL, kind TEXT NOT NULL, ms REAL NOT NULL, starts INTEGER, exits INTEGER, texts INTEGER,
     frames INTEGER, checkpointed INTEGER, lag_ms INTEGER, message_lag_ms INTEGER, queued_ms INTEGER);`,
  `CREATE TABLE spreads (at INTEGER NOT NULL, since INTEGER NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, p50 REAL NOT NULL,
     p99 REAL NOT NULL, max REAL NOT NULL, histogram TEXT NOT NULL);`,
  // Step 5: the starts of each UTC day by owner and program (`DailyStarts`). An empty text is a text that the trace did
  // not read, because a NULL in the key makes each row a new row.
  `CREATE TABLE daily_starts (day TEXT NOT NULL, owner TEXT NOT NULL, image TEXT NOT NULL, starts INTEGER NOT NULL,
     PRIMARY KEY (day, owner, image)) WITHOUT ROWID;`,
  // Step 6: the owner of `headroom status` on each start row (`StartOwner`), and in the counts of each day. The holder is
  // a text id of `texts`. A primary key cannot change, so a new table takes the counts. An old count gets the holder "".
  `ALTER TABLE starts ADD COLUMN holder INTEGER;
   ALTER TABLE starts ADD COLUMN holder_kind TEXT;
   CREATE TABLE daily_starts_6 (day TEXT NOT NULL, holder TEXT NOT NULL, holder_kind TEXT NOT NULL, owner TEXT NOT NULL,
     image TEXT NOT NULL, starts INTEGER NOT NULL, PRIMARY KEY (day, holder, holder_kind, owner, image)) WITHOUT ROWID;
   INSERT INTO daily_starts_6 (day, holder, holder_kind, owner, image, starts) SELECT day, '', '', owner, image, starts FROM daily_starts;
   DROP TABLE daily_starts;
   ALTER TABLE daily_starts_6 RENAME TO daily_starts;`,
  // Step 7: the reason of a start with no program or no command line (`MissReason`).
  "ALTER TABLE starts ADD COLUMN miss TEXT;",
  // Step 8: the cause of each slow step, from the writer (`SlowStep.causeKind`). An older row has no cause.
  `ALTER TABLE slow_steps ADD COLUMN cause TEXT;
   ALTER TABLE slow_steps ADD COLUMN cause_ms REAL;`,
];

/** This function gives the first 8 bytes of the SHA-256 of a text, as a signed 64-bit integer. */
function textHash(text: string): bigint {
  return createHash("sha256").update(text).digest().readBigInt64LE(0);
}

/**
 * Step 2 of the schema (H186). The first version of the log kept each text as it came, so a text can hold a secret. This
 * step gives the redacted text to each text that the redaction changes. When another text has the hash of the new text,
 * the changed text gets no hash, as in `#textId`.
 */
function redactTexts(db: DatabaseSync): void {
  const taken = db.prepare("SELECT id FROM texts WHERE hash = ? AND id <> ?");
  const update = db.prepare("UPDATE texts SET text = ?, hash = ? WHERE id = ?");
  for (const { id, text } of db.prepare("SELECT id, text FROM texts").all() as { id: number; text: string }[]) {
    const stored = redactCommand(text);
    if (stored === text) continue;
    const hash = textHash(stored);
    update.run(stored, taken.get(hash, id) === undefined ? hash : null, id);
  }
}

/** This function gives the Unix time in ms of a FILETIME. */
export function filetimeMs(filetime: bigint): number {
  return Number((filetime - FILETIME_UNIX) / 10_000n);
}

/** This function gives the FILETIME of a Unix time in ms. */
export function msFiletime(ms: number): bigint {
  return BigInt(Math.round(ms)) * 10_000n + FILETIME_UNIX;
}

/** The tables of the log. A name goes into SQL, so it comes only from this list. */
type LogTable = "starts" | "exits" | "slow_steps" | "spreads";

/**
 * This function gives the last rowid of a table with `at` before `cutoff`, or `null`. The rows come in the order of
 * time, so it is a binary search on the rowid. A probe reads the first row at or after a rowid, because a prune leaves a
 * gap at the start.
 */
function lastRowBefore(db: DatabaseSync, table: LogTable, cutoff: number): number | null {
  const bounds = db.prepare(`SELECT min(rowid) AS low, max(rowid) AS high FROM ${table}`).get() as { low: number | null; high: number | null };
  if (bounds.low === null || bounds.high === null) return null;
  const probe = db.prepare(`SELECT rowid AS id, at FROM ${table} WHERE rowid >= ? ORDER BY rowid LIMIT 1`);
  let low = bounds.low;
  let high = bounds.high;
  let answer: number | null = null;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const row = probe.get(middle) as { id: number; at: number } | undefined;
    if (row === undefined) break;
    if (row.at < cutoff) {
      answer = row.id;
      low = row.id + 1;
    } else high = middle - 1;
  }
  return answer;
}

/** This function gives the first rowid of a table with `at` at or after `from`, or 0 when all the rows are before it. */
function firstRowFrom(db: DatabaseSync, table: LogTable, from: number): number {
  const before = lastRowBefore(db, table, from);
  return before === null ? 0 : before + 1;
}

/** This function gives the UTC day of a time, for example "2026-12-05". */
function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** This function tells if a table of the file has a column. A file of an older version can have fewer columns. */
function hasColumn(db: DatabaseSync, table: "starts" | "daily_starts" | "slow_steps", column: string): boolean {
  return db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column) !== undefined;
}

/**
 * This function counts the start rows from the rowid `from` to the rowid `to` by UTC day, holder, owner and program. An
 * adoption is no start, so it does not count. The key of the map is the day, the holder, the holder kind, the owner and
 * the program, with the separator NUL. An empty text is a text that the trace did not read. A file of an older version
 * has no holder: its rows get the holder "".
 */
function countByDay(db: DatabaseSync, from: number, to: number): Map<string, number> {
  const holder = hasColumn(db, "starts", "holder") ? "holder, holder_kind" : "NULL AS holder, NULL AS holder_kind";
  const groups = db
    .prepare(
      `SELECT g.day AS day, h.text AS holder, g.holder_kind AS kind, p.text AS parent, i.text AS image, g.n AS n FROM (
         SELECT date(at / 1000, 'unixepoch') AS day, ${holder}, parent_command, image, count(*) AS n FROM starts
         WHERE rowid >= ? AND rowid <= ? AND NOT ${adoptedSql("")} GROUP BY day, holder, holder_kind, parent_command, image
       ) g LEFT JOIN texts h ON h.id = g.holder LEFT JOIN texts p ON p.id = g.parent_command LEFT JOIN texts i ON i.id = g.image`,
    )
    .all(from, to) as { day: string; holder: string | null; kind: string | null; parent: string | null; image: string | null; n: number }[];
  const counts = new Map<string, number>();
  for (const group of groups) {
    const key = [group.day, group.holder ?? "", group.holder === null ? "" : (group.kind ?? ""), commandProgram(group.parent) ?? "", group.image ?? ""].join("\u0000");
    counts.set(key, (counts.get(key) ?? 0) + group.n);
  }
  return counts;
}

/** The options of the writer. */
export interface StartLogWriterOptions {
  /** The clock. A test gives its own. */
  readonly now?: (() => number) | undefined;
  /** The monotonic clock that times each step, in ms (`performance.now` by default). A test gives its own. */
  readonly monotonic?: (() => number) | undefined;
  readonly keepMs?: number | undefined;
}

/** The name of the start log in its SQLite spans: the attribute `db.namespace`. */
export const START_LOG_NAMESPACE = "starts";

/**
 * The writer of the log. Only the reader thread of the trace makes one. That worker thread has no OpenTelemetry SDK, so the
 * statements of the writer make no spans. From `@mark1russell7/sqlite` 0.9.0, they also have no cost of the trace.
 */
export class StartLogWriter {
  readonly #path: string;
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #monotonic: () => number;
  readonly #keepMs: number;
  readonly #insertStart: StatementSync;
  readonly #insertExit: StatementSync;
  readonly #findText: StatementSync;
  readonly #insertText: StatementSync;
  readonly #touchText: StatementSync;
  readonly #insertSlow: StatementSync;
  readonly #insertSpread: StatementSync;
  readonly #setHolder: StatementSync;
  /** The id of each text and the time of its last use in the file, by its text. */
  readonly #texts = new Map<string, { id: number; last: number }>();
  /**
   * The rowid of each start row of the last `START_LOG_OWNER_WAIT_MS`, by `rowKey`, in the order of the writes. Only the
   * rows of this writer are in it, so an owner does not go to a row of an older daemon (`StartOwner`).
   */
  readonly #recentRows = new Map<string, { readonly id: number; readonly at: number }>();
  #owned = 0;
  /** The slow steps that wait for the next transaction. */
  #pendingSlow: SlowStep[] = [];
  /** The last steps, for the cause of a slow commit. */
  readonly #earlier: EarlierStep[] = [];
  /** The last text id that the parts of the current prune examined. */
  #sweptTexts = 0;
  #pruneLeft = false;
  /** The last old row of each table at the last prune. The next part counts the rows that became old after it. */
  readonly #oldTo = new Map<LogTable, number>();
  #newTexts = 0;
  #starts = 0;
  #withCommand = 0;
  #withCreated = 0;
  #adopted = 0;
  #exits = 0;
  #commits = 0;
  /** The commits at the last copy of the WAL. */
  #commitsAtCheckpoint = 0;
  #writeMs = 0;
  #slowestWriteMs = 0;
  #slowestLagMs = 0;
  #checkpoints = 0;
  #slowestCheckpointMs = 0;
  #slowSteps = 0;
  /** The histograms since the start of the writer. */
  #lag: Histogram = emptyHistogram();
  #write: Histogram = emptyHistogram();
  /** The histograms since the last rows of `spreads`, and the start of their time. */
  #periodLag: Histogram = emptyHistogram();
  #periodWrite: Histogram = emptyHistogram();
  #periodSince: number;

  constructor(path: string, options: StartLogWriterOptions = {}) {
    this.#path = path;
    this.#now = options.now ?? Date.now;
    this.#monotonic = options.monotonic ?? (() => performance.now());
    this.#keepMs = options.keepMs ?? START_LOG_KEEP_MS;
    this.#periodSince = this.#now();
    this.#db = openDatabase(path, { synchronous: "FULL", busyTimeoutMs: 1000, makeFolder: true, trace: sqliteTrace({ namespace: START_LOG_NAMESPACE }) });
    // A step of the migration or a statement can fail. Then the writer closes the file, so the file is not held open.
    try {
      migrate(this.#db, MIGRATIONS);
      this.#db.exec(`PRAGMA wal_autocheckpoint = ${BACKSTOP_FRAMES}`);
      this.#insertStart = this.#db.prepare(
        "INSERT INTO starts (at, key, pid, ppid, created, image, command, parent_command, reuse_ms, miss) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      this.#insertExit = this.#db.prepare("INSERT INTO exits (at, key, pid, code, created) VALUES (?, ?, ?, ?, ?)");
      this.#findText = this.#db.prepare("SELECT id, text, last FROM texts WHERE hash = ?");
      this.#insertText = this.#db.prepare("INSERT INTO texts (hash, text, last) VALUES (?, ?, ?)");
      this.#touchText = this.#db.prepare("UPDATE texts SET last = ? WHERE id = ?");
      this.#insertSlow = this.#db.prepare(
        `INSERT INTO slow_steps (at, kind, ms, starts, exits, texts, frames, checkpointed, lag_ms, message_lag_ms, queued_ms, cause, cause_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      this.#insertSpread = this.#db.prepare("INSERT INTO spreads (at, since, kind, n, p50, p99, max, histogram) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      this.#setHolder = this.#db.prepare("UPDATE starts SET holder = ?, holder_kind = ? WHERE rowid = ?");
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  /**
   * This function writes the histograms since the last rows of `spreads`, and starts the next time. It runs inside a
   * transaction. An empty histogram gets no row.
   */
  #flushSpreads(at: number): void {
    for (const [kind, histogram] of [["lag", this.#periodLag], ["write", this.#periodWrite]] as const) {
      const spread = spreadOf(histogram);
      if (spread === null) continue;
      this.#insertSpread.run(at, this.#periodSince, kind, spread.count, spread.p50, spread.p99, spread.max, JSON.stringify(histogram));
    }
    this.#periodLag = emptyHistogram();
    this.#periodWrite = emptyHistogram();
    this.#periodSince = at;
  }

  /** This function keeps a slow step for the next transaction. */
  #slow(step: SlowStep): void {
    this.#slowSteps++;
    if (this.#pendingSlow.length >= PENDING_SLOW) this.#pendingSlow.shift();
    this.#pendingSlow.push(step);
  }

  /** This function writes the slow steps that wait. It runs inside a transaction. */
  #flushSlow(): void {
    for (const s of this.#pendingSlow) {
      this.#insertSlow.run(s.at, s.kind, s.ms, s.starts, s.exits, s.texts, s.frames, s.checkpointed, s.lagMs, s.messageLagMs, s.queuedMs, s.causeKind, s.causeMs);
    }
  }

  /** This function keeps a step for the cause of the commits after it. */
  #ended(kind: SlowStepKind, begin: number): void {
    if (this.#earlier.length >= EARLIER_STEPS) this.#earlier.shift();
    this.#earlier.push({ kind, begin, end: this.#now() });
  }

  /**
   * This function gives the id of a text, and writes the text when the file does not have it. The file keeps the text only
   * after the redaction of H186. The memory keeps the id under the text as it came, so a known text costs no redaction.
   */
  #textId(text: string | null, now: number): number | null {
    if (text === null) return null;
    const cached = this.#texts.get(text);
    if (cached !== undefined) {
      if (now - cached.last >= TOUCH_EVERY_MS) {
        this.#touchText.run(now, cached.id);
        cached.last = now;
      }
      return cached.id;
    }
    const stored = redactCommand(text);
    const hash = textHash(stored);
    const found = this.#findText.get(hash) as { id: number; text: string; last: number } | undefined;
    let entry: { id: number; last: number };
    if (found !== undefined && found.text === stored) {
      entry = { id: found.id, last: found.last };
      if (now - found.last >= TOUCH_EVERY_MS) {
        this.#touchText.run(now, found.id);
        entry.last = now;
      }
    } else {
      // A different text with the same hash gets no hash, so the search never finds it. The memory still finds it.
      entry = { id: Number(this.#insertText.run(found === undefined ? hash : null, stored, now).lastInsertRowid), last: now };
      this.#newTexts++;
    }
    if (this.#texts.size >= CACHED_TEXTS) this.#texts.clear();
    this.#texts.set(text, entry);
    return entry.id;
  }

  /**
   * This function forgets the rowids of the start rows older than `START_LOG_OWNER_WAIT_MS`, and the oldest ones above
   * `OWNER_ROWS_KEPT`. The map has the order of the writes, so the oldest rows come first.
   */
  #forgetOldRows(now: number): void {
    for (const [key, row] of this.#recentRows) {
      if (now - row.at < START_LOG_OWNER_WAIT_MS && this.#recentRows.size <= OWNER_ROWS_KEPT) break;
      this.#recentRows.delete(key);
    }
  }

  /**
   * This function writes the rows in one transaction, with the slow steps that wait. When it ends, the rows are on the
   * disk. A commit above `START_LOG_SLOW_MS`, or with a lag above it, waits for the next transaction as a slow step.
   *
   * The same transaction writes each owner of `owners` on its start row (`StartOwner`), after the new rows. An owner whose
   * row this writer did not write in the last `START_LOG_OWNER_WAIT_MS` changes no row.
   */
  write(starts: readonly StartRow[], exits: readonly ExitRow[], owners: readonly StartOwner[] = []): void {
    if (starts.length === 0 && exits.length === 0 && owners.length === 0) return;
    const begin = this.#monotonic();
    const now = this.#now();
    const textsBefore = this.#newTexts;
    const spreadsDue = now - this.#periodSince >= START_LOG_SPREAD_EVERY_MS;
    let owned = 0;
    // The times of the write lock and of the last row split a slow commit into its parts.
    let locked = begin;
    let written = begin;
    transaction(this.#db, () => {
      locked = this.#monotonic();
      for (const row of starts) {
        const id = this.#insertStart.run(
          row.at, row.key, row.pid, row.ppid, row.created,
          this.#textId(row.image, now), this.#textId(row.command, now), this.#textId(row.parentCommand, now), row.reuseMs, row.miss ?? null,
        ).lastInsertRowid;
        this.#recentRows.set(rowKey(row.key, row.pid, row.at), { id: Number(id), at: row.at });
      }
      for (const row of exits) this.#insertExit.run(row.at, row.key, row.pid, row.exitCode, row.created);
      for (const owner of owners) {
        const row = this.#recentRows.get(rowKey(owner.key, owner.pid, owner.at));
        if (row === undefined) continue;
        this.#setHolder.run(this.#textId(owner.owner, now), owner.kind, row.id);
        owned++;
      }
      this.#flushSlow();
      if (spreadsDue) this.#flushSpreads(now);
      written = this.#monotonic();
    });
    this.#owned += owned;
    this.#forgetOldRows(now);
    this.#pendingSlow = [];
    const done = this.#monotonic();
    const ms = done - begin;
    const end = this.#now();
    this.#commits++;
    this.#writeMs += ms;
    this.#slowestWriteMs = Math.max(this.#slowestWriteMs, ms);
    this.#exits += exits.length;
    let lagMs: number | null = null;
    let messageLagMs: number | null = null;
    const lags: number[] = [];
    let oldest = Infinity;
    let worst: WorstRow | null = null;
    for (const row of exits) oldest = Math.min(oldest, row.at);
    for (const row of starts) {
      oldest = Math.min(oldest, row.at);
      const createdMs = row.created === null ? null : filetimeMs(row.created);
      // The age of an adopted process is no delay of the log (2026-11-17: 4,956,209 ms at the start of the daemon).
      if (createdMs !== null && row.at - createdMs > START_LOG_ADOPT_MS) {
        this.#adopted++;
        continue;
      }
      this.#starts++;
      if (row.command !== null) this.#withCommand++;
      if (createdMs === null) continue;
      this.#withCreated++;
      lags.push(end - createdMs);
      if (worst === null || createdMs < worst.created) worst = { created: createdMs, at: row.at };
      lagMs = Math.max(lagMs ?? -Infinity, end - createdMs);
      messageLagMs = Math.max(messageLagMs ?? -Infinity, row.at - createdMs);
    }
    if (lagMs !== null) this.#slowestLagMs = Math.max(this.#slowestLagMs, lagMs);
    this.#lag = addAllToHistogram(this.#lag, lags);
    this.#periodLag = addAllToHistogram(this.#periodLag, lags);
    this.#write = addToHistogram(this.#write, ms);
    this.#periodWrite = addToHistogram(this.#periodWrite, ms);
    const slow = ms > START_LOG_SLOW_MS || (lagMs !== null && lagMs > START_LOG_SLOW_MS);
    const cause = slow ? commitCause({ lockMs: locked - begin, rowsMs: written - locked, syncMs: done - written }, now, worst, this.#earlier) : null;
    this.#ended("commit", now);
    if (cause === null) return;
    this.#slow({
      at: end,
      kind: "commit",
      ms: Math.round(ms * 10) / 10,
      starts: starts.length,
      exits: exits.length,
      texts: this.#newTexts - textsBefore,
      frames: null,
      checkpointed: null,
      lagMs: lagMs === null ? null : Math.round(lagMs),
      messageLagMs: messageLagMs === null ? null : Math.round(messageLagMs),
      queuedMs: Math.max(0, Math.round(now - oldest)),
      causeKind: cause.kind,
      causeMs: Math.round(cause.ms * 10) / 10,
    });
  }

  /**
   * This function copies the pages of the WAL into the file, with no wait for a reader (a PASSIVE checkpoint). The caller
   * runs it after a commit, so a slow copy does not delay the rows of the commit. It does nothing when no commit came
   * since the last copy. It gives the pages in the WAL and the pages that it copied, or `null` for no copy.
   */
  checkpoint(): { readonly frames: number; readonly checkpointed: number } | null {
    if (this.#commits === this.#commitsAtCheckpoint) return null;
    const begin = this.#monotonic();
    const from = this.#now();
    const row = this.#db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as { busy: number; log: number; checkpointed: number };
    const ms = this.#monotonic() - begin;
    this.#commitsAtCheckpoint = this.#commits;
    this.#checkpoints++;
    this.#slowestCheckpointMs = Math.max(this.#slowestCheckpointMs, ms);
    this.#ended("checkpoint", from);
    const result = { frames: row.log, checkpointed: row.checkpointed };
    if (ms > START_LOG_SLOW_MS) {
      const rounded = Math.round(ms * 10) / 10;
      this.#slow({
        at: this.#now(), kind: "checkpoint", ms: rounded, starts: null, exits: null, texts: null,
        frames: result.frames, checkpointed: result.checkpointed, lagMs: null, messageLagMs: null, queuedMs: null, causeKind: "checkpoint", causeMs: rounded,
      });
    }
    return result;
  }

  /**
   * This function adds the start rows to the rowid `last` to the counts of `daily_starts`. It runs inside the transaction
   * of the prune, before the delete of the same rows. Thus each row counts one time, also after a crash or a restart.
   */
  #rollUp(last: number): void {
    const upsert = this.#db.prepare(
      `INSERT INTO daily_starts (day, holder, holder_kind, owner, image, starts) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (day, holder, holder_kind, owner, image) DO UPDATE SET starts = starts + excluded.starts`,
    );
    for (const [key, n] of countByDay(this.#db, 0, last)) {
      const [day = "", holder = "", kind = "", owner = "", image = ""] = key.split("\u0000");
      upsert.run(day, holder, kind, owner, image, n);
    }
  }

  /**
   * This function deletes the rows older than the keep time before the newest row, and the texts that no kept row can
   * name. Before the delete, it adds the deleted starts to the counts of each day (`daily_starts`). It also deletes the
   * counts of the days before the last `START_LOG_DAILY_KEEP_DAYS` days. It gives the counts of the deleted rows.
   *
   * One call deletes one part of `maxRows` rows of each table, the oldest first. `pruneLeft` then tells if the next call has work.
   * A later part deletes two times the rows that became old since the part before, when that is more than `maxRows`. Thus the
   * log does not grow on a slow disk with long pauses between the parts.
   * The texts come after the last old row, so no kept row loses its text.
   */
  prune(maxRows: number = Infinity): { readonly starts: number; readonly exits: number; readonly texts: number } {
    const newest = Math.max(
      (this.#db.prepare("SELECT at FROM starts ORDER BY rowid DESC LIMIT 1").get() as { at: number } | undefined)?.at ?? 0,
      (this.#db.prepare("SELECT at FROM exits ORDER BY rowid DESC LIMIT 1").get() as { at: number } | undefined)?.at ?? 0,
    );
    if (newest === 0) return { starts: 0, exits: 0, texts: 0 };
    const cutoff = newest - this.#keepMs;
    const begin = this.#monotonic();
    const from = this.#now();
    let left = false;
    let part = maxRows;
    const result = transaction(this.#db, () => {
      const count = (table: LogTable, roll = false): number => {
        const old = lastRowBefore(this.#db, table, cutoff);
        if (old === null) return 0;
        const first = (this.#db.prepare(`SELECT min(rowid) AS id FROM ${table}`).get() as { id: number }).id;
        const aged = this.#pruneLeft ? old - (this.#oldTo.get(table) ?? old) : 0;
        const rows = Math.max(maxRows, Math.min(2 * aged, PRUNE_PART_GROWTH * maxRows));
        this.#oldTo.set(table, old);
        part = Math.max(part, rows);
        const last = Math.min(old, first + rows - 1);
        if (last < old) left = true;
        if (roll) this.#rollUp(last);
        return Number(this.#db.prepare(`DELETE FROM ${table} WHERE rowid <= ?`).run(last).changes);
      };
      const starts = count("starts", true);
      this.#db.prepare("DELETE FROM daily_starts WHERE day < ?").run(dayOf(newest - (START_LOG_DAILY_KEEP_DAYS - 1) * DAY_MS));
      const exits = count("exits");
      count("slow_steps");
      count("spreads");
      const texts = left ? 0 : this.#pruneTexts(cutoff - TOUCH_EVERY_MS, PRUNE_TEXTS_PER_ROW * part);
      this.#flushSlow();
      return { starts, exits, texts };
    });
    this.#pruneLeft = left || this.#sweptTexts > 0;
    this.#pendingSlow = [];
    const ms = this.#monotonic() - begin;
    this.#ended("prune", from);
    if (ms > START_LOG_SLOW_MS) {
      const rounded = Math.round(ms * 10) / 10;
      this.#slow({
        at: this.#now(), kind: "prune", ms: rounded, starts: result.starts, exits: result.exits, texts: result.texts,
        frames: null, checkpointed: null, lagMs: null, messageLagMs: null, queuedMs: null, causeKind: "prune", causeMs: rounded,
      });
    }
    return result;
  }

  /** True when the last prune did not delete all the old rows and texts. The next call goes on. */
  get pruneLeft(): boolean {
    return this.#pruneLeft;
  }

  /**
   * This function examines the next `count` texts, and deletes the texts with their last use before `before`. The prune uses
   * it inside its transaction, when no old row is left. A kept row is at or after the cutoff of the rows. The last use of each
   * of its texts is at most `TOUCH_EVERY_MS` before it.
   */
  #pruneTexts(before: number, count: number): number {
    const next = Number.isFinite(count)
      ? (this.#db.prepare("SELECT id FROM texts WHERE id > ? ORDER BY id LIMIT 1 OFFSET ?").get(this.#sweptTexts, count - 1) as { id: number } | undefined)
      : undefined;
    const to = next?.id ?? Number.MAX_SAFE_INTEGER;
    const texts = Number(this.#db.prepare("DELETE FROM texts WHERE id > ? AND id <= ? AND last < ?").run(this.#sweptTexts, to, before).changes);
    this.#sweptTexts = next?.id ?? 0;
    // The memory forgets each text that the file does not have now. A known text stays, so the next commits stay small.
    if (texts > 0) for (const [text, entry] of this.#texts) if (entry.last < before) this.#texts.delete(text);
    return texts;
  }

  /** This function gives the facts of the writer. */
  stats(failure: string | null = null): StartLogStats {
    return {
      path: this.#path,
      starts: this.#starts,
      withCommand: this.#withCommand,
      withCreated: this.#withCreated,
      adopted: this.#adopted,
      exits: this.#exits,
      owned: this.#owned,
      commits: this.#commits,
      writeMs: Math.round(this.#writeMs * 10) / 10,
      slowestWriteMs: Math.round(this.#slowestWriteMs * 10) / 10,
      slowestLagMs: Math.round(this.#slowestLagMs),
      checkpoints: this.#checkpoints,
      slowestCheckpointMs: Math.round(this.#slowestCheckpointMs * 10) / 10,
      slowSteps: this.#slowSteps,
      lagSpread: spreadOf(this.#lag),
      writeSpread: spreadOf(this.#write),
      failure,
    };
  }

  /** This function writes the slow steps that wait and the histograms of the last time, and closes the file. */
  close(): void {
    try {
      if (this.#pendingSlow.length > 0 || this.#periodLag.n > 0 || this.#periodWrite.n > 0) {
        transaction(this.#db, () => {
          this.#flushSlow();
          this.#flushSpreads(this.#now());
        });
      }
      this.#pendingSlow = [];
    } finally {
      this.#db.close();
    }
  }
}

/** A start of the log, with its texts and its exit. */
export interface LoggedStart {
  readonly at: number;
  readonly key: number;
  readonly pid: number;
  readonly ppid: number | null;
  /** The FILETIME of the creation, as decimal text: it has more digits than a number keeps. */
  readonly created: string | null;
  /** The creation time in ms since the Unix epoch. */
  readonly createdAt: number | null;
  readonly image: string | null;
  readonly command: string | null;
  readonly parentCommand: string | null;
  readonly reuseMs: number | null;
  /** The reason when the row has no program or no command line, or `null`. A row of an older version has no reason. */
  readonly miss: MissReason | null;
  /** True for an adoption: the process ran before the trace put it in a job, so its row is no start. */
  readonly adopted: boolean;
  /** The first exit of the pid after the start, before the next start of the pid. */
  readonly exit: { readonly at: number; readonly exitCode: number | null } | null;
}

/** The span of the log. */
export interface StartLogSpan {
  readonly from: number | null;
  readonly to: number | null;
  readonly starts: number;
  readonly exits: number;
}

/** This function opens the log to read it. The file must exist. */
export function openStartLog(path: string): DatabaseSync {
  return openDatabase(path, { readOnly: true, busyTimeoutMs: 2000 });
}

/** This function gives the span of the log: its first and last times and its counts of rows. */
export function startLogSpan(db: DatabaseSync): StartLogSpan {
  const starts = db.prepare("SELECT min(at) AS first, max(at) AS last, count(*) AS n FROM starts").get() as { first: number | null; last: number | null; n: number };
  const exits = db.prepare("SELECT min(at) AS first, max(at) AS last, count(*) AS n FROM exits").get() as { first: number | null; last: number | null; n: number };
  const firsts = [starts.first, exits.first].filter((value): value is number => value !== null);
  const lasts = [starts.last, exits.last].filter((value): value is number => value !== null);
  return { from: firsts.length === 0 ? null : Math.min(...firsts), to: lasts.length === 0 ? null : Math.max(...lasts), starts: starts.n, exits: exits.n };
}

/**
 * This function gives the columns of a start with its texts. A read opens the file with no migration, so a file of an older
 * version has no column `miss`.
 */
function startColumns(db: DatabaseSync): string {
  const miss = db.prepare("SELECT 1 FROM pragma_table_info('starts') WHERE name = 'miss'").get() === undefined ? "NULL" : "s.miss";
  return `${miss} AS miss, ${START_COLUMNS}`;
}

const START_COLUMNS = `s.rowid AS id, s.at, s.key, s.pid, s.ppid, CAST(s.created AS TEXT) AS created, s.reuse_ms AS reuseMs, ${adoptedSql("s.")} AS adopted,
  i.text AS image, c.text AS command, p.text AS parentCommand
  FROM starts s LEFT JOIN texts i ON i.id = s.image LEFT JOIN texts c ON c.id = s.command LEFT JOIN texts p ON p.id = s.parent_command`;

interface StartRecord {
  readonly id: number;
  readonly at: number;
  readonly key: number;
  readonly pid: number;
  readonly ppid: number | null;
  readonly created: string | null;
  readonly reuseMs: number | null;
  readonly miss: MissReason | null;
  readonly adopted: number;
  readonly image: string | null;
  readonly command: string | null;
  readonly parentCommand: string | null;
}

/** This function gives the logged start of a record, with its exit when the exit comes before the next start of the pid. */
function loggedStart(record: StartRecord, exit: { readonly at: number; readonly code: number | null } | undefined, next: { readonly at: number } | undefined): LoggedStart {
  const ended = exit !== undefined && (next === undefined || exit.at <= next.at) ? { at: exit.at, exitCode: exit.code } : null;
  const { id: _id, ...rest } = record;
  return { ...rest, adopted: record.adopted === 1, createdAt: record.created === null ? null : filetimeMs(BigInt(record.created)), exit: ended };
}

/**
 * This function adds the exit to a start: the first exit of its pid after it, before the next start of the pid. The search
 * of a batch (`withExits`) gives `after`: the last rows that it read. Then this search reads only the newer rows.
 */
function withExit(db: DatabaseSync, record: StartRecord, after: { readonly startRow: number; readonly exitRow: number } | null = null): LoggedStart {
  const next = db.prepare("SELECT at FROM starts WHERE rowid > ? AND pid = ? ORDER BY rowid LIMIT 1").get(Math.max(record.id, after?.startRow ?? 0), record.pid) as
    | { at: number }
    | undefined;
  const from = Math.max(firstRowFrom(db, "exits", record.at), after === null ? 0 : after.exitRow + 1);
  // An exit with another creation time is of another process with the pid. An exit with no creation time is of a process
  // whose handle the reader did not hold: it joins by the time only.
  const exit = (
    record.created === null
      ? db.prepare("SELECT at, code FROM exits WHERE rowid >= ? AND pid = ? AND created IS NULL ORDER BY rowid LIMIT 1").get(from, record.pid)
      : db.prepare("SELECT at, code FROM exits WHERE rowid >= ? AND pid = ? AND (created IS NULL OR created = ?) ORDER BY rowid LIMIT 1").get(from, record.pid, BigInt(record.created))
  ) as { at: number; code: number | null } | undefined;
  return loggedStart(record, exit, next);
}

/** When a search gives no end, the search of the exits of a batch reads the rows of this time after its last start. */
export const START_LOG_EXIT_SPAN_MS = 600_000;

/** This function gives the first index from 0 to `length` where `below` is false. `below` is true for a prefix only. */
function lowerBound(length: number, below: (index: number) => boolean): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (below(middle)) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * This function adds the exits to the starts of a search, the oldest first, with one read of a range of rowids in each
 * table. Before 2026-11-18, each start read the rows after it, to its exit or to the end of the log. On a log of 1.3 million
 * rows, that took 168 ms for each start, and 15 minutes for the 4314 starts before a bugcheck.
 *
 * - `until` is the time of the last row that the search reads. Each newer row is out of the search. After a stop, the rows
 *   of the next boot have new processes with the old pids.
 * - With no `until`, the search reads the rows to `START_LOG_EXIT_SPAN_MS` after the last start. A start with no exit and
 *   no next start in that span gets the search of one start (`withExit`), from the end of the span.
 */
function withExits(db: DatabaseSync, records: readonly StartRecord[], until: number | undefined): LoggedStart[] {
  const first = records[0];
  const last = records.at(-1);
  if (first === undefined || last === undefined) return [];
  const end = Math.max(until ?? last.at + START_LOG_EXIT_SPAN_MS, last.at);
  const startEnd = lastRowBefore(db, "starts", end + 1) ?? last.id;
  const exitFrom = firstRowFrom(db, "exits", first.at);
  const exitEnd = lastRowBefore(db, "exits", end + 1) ?? exitFrom - 1;
  // The next start of the pid of each start: a walk from the newest row, which keeps the oldest start of each pid seen.
  const starts = db.prepare("SELECT rowid AS id, at, pid FROM starts WHERE rowid >= ? AND rowid <= ? ORDER BY rowid DESC").all(first.id, startEnd) as {
    id: number;
    at: number;
    pid: number;
  }[];
  const ids = new Set(records.map((record) => record.id));
  const seen = new Map<number, { readonly at: number }>();
  const nextOf = new Map<number, { readonly at: number }>();
  for (const row of starts) {
    const next = seen.get(row.pid);
    if (next !== undefined && ids.has(row.id)) nextOf.set(row.id, next);
    seen.set(row.pid, { at: row.at });
  }
  const exits = db.prepare("SELECT at, pid, code, CAST(created AS TEXT) AS created FROM exits WHERE rowid >= ? AND rowid <= ? ORDER BY rowid").all(exitFrom, exitEnd) as {
    at: number;
    pid: number;
    code: number | null;
    created: string | null;
  }[];
  const exitsOf = new Map<number, number[]>();
  exits.forEach((exit, index) => {
    const list = exitsOf.get(exit.pid);
    if (list === undefined) exitsOf.set(exit.pid, [index]);
    else list.push(index);
  });
  return records.map((record) => {
    // The first exit of the pid at or after the start, with the creation rule of `withExit`.
    const from = lowerBound(exits.length, (index) => (exits[index]?.at ?? Infinity) < record.at);
    const list = exitsOf.get(record.pid) ?? [];
    const exit = list
      .slice(lowerBound(list.length, (index) => (list[index] ?? Infinity) < from))
      .map((index) => exits[index])
      .find((each) => each !== undefined && (record.created === null ? each.created === null : each.created === null || each.created === record.created));
    const next = nextOf.get(record.id);
    if (until === undefined && exit === undefined && next === undefined) return withExit(db, record, { startRow: startEnd, exitRow: exitEnd });
    return loggedStart(record, exit, next);
  });
}

/** This function gives the starts of a pid in the log, the newest first, each with its exit. */
export function startsOfPid(db: DatabaseSync, pid: number, limit = 20): LoggedStart[] {
  const records = db.prepare(`SELECT ${startColumns(db)} WHERE s.pid = ? ORDER BY s.rowid DESC LIMIT ?`).all(pid, limit) as unknown as StartRecord[];
  return records.map((record) => withExit(db, record));
}

/**
 * This function gives the parents of a start in the log, the nearest first. A parent is the newest start of the parent
 * pid before the start of its child. It stops at a parent that the log does not have, or at `depth` parents.
 */
export function parentsOf(db: DatabaseSync, start: LoggedStart, depth = 8): LoggedStart[] {
  const parents: LoggedStart[] = [];
  const find = db.prepare(`SELECT ${startColumns(db)} WHERE s.pid = ? AND s.at <= ? ORDER BY s.rowid DESC LIMIT 1`);
  let child = start;
  while (parents.length < depth && child.ppid !== null && child.ppid !== 0) {
    const record = find.get(child.ppid, child.at) as unknown as StartRecord | undefined;
    if (record === undefined) break;
    const parent = withExit(db, record);
    // A parent is older than its child. An older pid holder with the same pid is not the parent.
    if (parent.exit !== null && parent.exit.at < child.at) break;
    parents.push(parent);
    child = parent;
  }
  return parents;
}

/** The time, in ms, before the start of a process in which `sessionOfStart` looks for each parent. The table has no index on the pid. */
export const START_LOG_PARENT_SPAN_MS = 3_600_000;

/** The part of a start row that `sessionOfStart` reads. */
interface HolderRow {
  readonly id: number;
  readonly at: number;
  readonly pid: number;
  readonly ppid: number | null;
  readonly kind: string | null;
  readonly holder: string | null;
}

/**
 * This function gives the name of the session that started a process, from the log, or `null`. The process is its pid and
 * its creation time, in ms since the Unix epoch. Thus a row of another process with the pid does not count.
 *
 * The owner of the row of the process comes first. When it names no session, the search goes up the parents. A parent is
 * the newest start of the parent pid before its child, with no exit before its child.
 */
export function sessionOfStart(db: DatabaseSync, pid: number, createdAt: number, depth = 8): string | null {
  if (createdAt <= 0 || !hasColumn(db, "starts", "holder")) return null;
  const columns = "s.rowid AS id, s.at, s.pid, s.ppid, s.holder_kind AS kind, h.text AS holder FROM starts s LEFT JOIN texts h ON h.id = s.holder";
  const low = msFiletime(createdAt - 1);
  let row = db
    .prepare(`SELECT ${columns} WHERE s.rowid >= ? AND s.pid = ? AND s.created >= ? AND s.created <= ? ORDER BY s.rowid LIMIT 1`)
    .get(firstRowFrom(db, "starts", createdAt - 1000), pid, low, low + 20_000n) as HolderRow | undefined;
  const oldest = firstRowFrom(db, "starts", createdAt - START_LOG_PARENT_SPAN_MS);
  const parentOf = db.prepare(`SELECT ${columns} WHERE s.rowid >= ? AND s.rowid < ? AND s.pid = ? ORDER BY s.rowid DESC LIMIT 1`);
  const exitOf = db.prepare("SELECT 1 FROM exits WHERE rowid >= ? AND at < ? AND pid = ? LIMIT 1");
  for (let step = 0; row !== undefined && step <= depth; step += 1) {
    if (row.kind === "session" && row.holder?.startsWith("session:") === true) return row.holder.slice("session:".length);
    if (row.ppid === null || row.ppid === 0) return null;
    const child: HolderRow = row;
    row = parentOf.get(oldest, child.id, row.ppid) as HolderRow | undefined;
    // An exit of the pid before the child shows that another process had the pid at that time.
    if (row !== undefined && exitOf.get(firstRowFrom(db, "exits", row.at), child.at, row.pid) !== undefined) return null;
  }
  return null;
}

/**
 * This function gives the starts with a time from `from` to `to`, the oldest first, with their exits. The search of the
 * exits reads no row after `until`, when it is given (see `withExits`).
 */
export function startsBetween(db: DatabaseSync, from: number, to: number, limit = 100_000, until?: number): LoggedStart[] {
  const first = firstRowFrom(db, "starts", from);
  const records = db.prepare(`SELECT ${startColumns(db)} WHERE s.rowid >= ? AND s.at <= ? ORDER BY s.rowid LIMIT ?`).all(first, to, limit) as unknown as StartRecord[];
  return withExits(db, records, until);
}

/** This function gives the time of the newest start before `before`, or `null`. It is a binary search on the rowid, not a scan. */
export function lastStartBefore(db: DatabaseSync, before: number): number | null {
  const row = lastRowBefore(db, "starts", before);
  return row === null ? null : (db.prepare("SELECT at FROM starts WHERE rowid = ?").get(row) as { at: number }).at;
}

/**
 * This function gives the slow steps of the writer from `from` to `to`, in the order of time (H199). A file of an older
 * version has no table of slow steps: it gives none. A file with no column of the cause gives `null` causes.
 */
export function slowStepsBetween(db: DatabaseSync, from: number, to: number, limit = 10_000): SlowStep[] {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'slow_steps'").get() === undefined) return [];
  const first = firstRowFrom(db, "slow_steps", from);
  const cause = hasColumn(db, "slow_steps", "cause") ? "cause AS causeKind, cause_ms AS causeMs" : "NULL AS causeKind, NULL AS causeMs";
  const rows = db
    .prepare(
      `SELECT at, kind, ms, starts, exits, texts, frames, checkpointed, lag_ms AS lagMs, message_lag_ms AS messageLagMs, queued_ms AS queuedMs, ${cause}
       FROM slow_steps WHERE rowid >= ? AND at <= ? ORDER BY rowid LIMIT ?`,
    )
    .all(first, to, limit) as unknown as (Omit<SlowStep, "causeKind"> & { readonly causeKind: string | null })[];
  return rows.map((row) => ({ ...row, causeKind: row.causeKind !== null && isSlowCauseKind(row.causeKind) ? row.causeKind : null }));
}

/** This function reads a histogram of a row of `spreads`, or `null` for a text of another shape. */
function storedHistogram(text: string): Histogram | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const h = value as Record<string, unknown>;
  const numbers = ["relativeError", "n", "sum", "min", "max", "zeros"].every((key) => typeof h[key] === "number");
  const bucket = (item: unknown): boolean => {
    if (typeof item !== "object" || item === null) return false;
    const { index, count } = item as Record<string, unknown>;
    return Number.isInteger(index) && Number.isInteger(count) && (count as number) > 0;
  };
  const buckets = (list: unknown): list is HistogramBucket[] => Array.isArray(list) && list.every(bucket);
  return numbers && buckets(h["positive"]) && buckets(h["negative"]) ? (h as unknown as Histogram) : null;
}

/** The spreads of the start log over a time (H199). */
export interface StartLogSpreads {
  /** The start of the first row and the end of the last row that the merge has, or `null` for no row. */
  readonly from: number | null;
  readonly to: number | null;
  /** The time that the merged rows cover, in ms. A time with no daemon has no row, so it does not count. */
  readonly coveredMs: number;
  readonly lag: StartLogSpread | null;
  readonly write: StartLogSpread | null;
}

/**
 * This function merges the rows of `spreads` that end from `from` to `to` (H199). Each row has 10 minutes, so the time of
 * the merge can start up to 10 minutes before `from`. A row of another shape, or with another relative error, does not
 * count. A file of an older version has no table of spreads: it gives no spread.
 */
export function startLogSpreads(db: DatabaseSync, from: number, to: number): StartLogSpreads {
  const none: StartLogSpreads = { from: null, to: null, coveredMs: 0, lag: null, write: null };
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'spreads'").get() === undefined) return none;
  const first = firstRowFrom(db, "spreads", from);
  const rows = db.prepare("SELECT at, since, kind, histogram FROM spreads WHERE rowid >= ? AND at <= ? ORDER BY rowid").all(first, to) as {
    at: number;
    since: number;
    kind: string;
    histogram: string;
  }[];
  const merged = new Map<SpreadKind, Histogram>();
  let start: number | null = null;
  let end: number | null = null;
  // The two kinds have the same periods, so each period counts one time.
  const periods = new Map<number, number>();
  for (const row of rows) {
    if (row.kind !== "lag" && row.kind !== "write") continue;
    const histogram = storedHistogram(row.histogram);
    if (histogram === null) continue;
    const before = merged.get(row.kind) ?? emptyHistogram(histogram.relativeError);
    if (before.relativeError !== histogram.relativeError) continue;
    merged.set(row.kind, mergeHistograms(before, histogram));
    start = Math.min(start ?? row.since, row.since);
    end = Math.max(end ?? row.at, row.at);
    periods.set(row.at, row.at - Math.max(row.since, from));
  }
  const spread = (kind: SpreadKind): StartLogSpread | null => {
    const histogram = merged.get(kind);
    return histogram === undefined ? null : spreadOf(histogram);
  };
  const coveredMs = [...periods.values()].reduce((sum, ms) => sum + ms, 0);
  return { from: start, to: end, coveredMs, lag: spread("lag"), write: spread("write") };
}

/** The result of the lag gate. `not-measured` is no pass: the log has too few histograms of the span. */
export type StartLogLagState = "holds" | "above" | "not-measured";

/** The lag gate of the start log over a span: the p99 lag against its limit. */
export interface StartLogLagGate {
  readonly state: StartLogLagState;
  readonly limitMs: number;
  readonly p99Ms: number | null;
  /** The median lag and the largest lag of the span, in ms, or `null` with no histogram. The gate does not use them. */
  readonly p50Ms: number | null;
  readonly maxMs: number | null;
  /** The part of the span that the histograms cover, from 0 to 1. */
  readonly covered: number;
}

/**
 * This function examines the p99 lag of a span against `START_LOG_LAG_P99_MS`. The histograms must cover 90 % of the span.
 * Thus a quiet hour after a restart does not pass as a measure of a day.
 */
export function startLogLagGate(spreads: StartLogSpreads, spanMs: number): StartLogLagGate {
  const covered = spanMs <= 0 ? 0 : Math.min(1, Math.round((spreads.coveredMs / spanMs) * 1000) / 1000);
  const p99Ms = spreads.lag?.p99 ?? null;
  const state = p99Ms === null || covered < START_LOG_LAG_COVER ? "not-measured" : p99Ms <= START_LOG_LAG_P99_MS ? "holds" : "above";
  return { state, limitMs: START_LOG_LAG_P99_MS, p99Ms, p50Ms: spreads.lag?.p50 ?? null, maxMs: spreads.lag?.max ?? null, covered };
}

/**
 * The state of the system in the minute of a slow step (H199), from the 1-minute samples of the store. Each field is
 * `null` when no sample is near.
 */
export interface SlowStepContext {
  readonly memoryFreeMb: number | null;
  readonly commitFreeMb: number | null;
  readonly coresUsed: number | null;
  readonly cores: number | null;
  /** The starts of the trace in one minute. */
  readonly tracedPerMinute: number | null;
  /** The drive with the most busy time in the minute, with its busy time from 0 to 100. */
  readonly busiestDrive?: { readonly mount: string; readonly busyPercent: number } | null;
}

/** The cause of a slow step, with its text. */
export interface SlowCause {
  readonly kind: SlowCauseKind;
  readonly text: string;
}

/** This function writes a count of ms with the separators of thousands. */
function msText(ms: number): string {
  return `${Math.round(ms).toLocaleString("en-US")} ms`;
}

/** This function writes the state of the system in the minute of a step, or an empty text for no sample. */
function contextText(context: SlowStepContext | null): string {
  if (context === null) return "";
  const parts: string[] = [];
  const gb = (mb: number): string => `${(mb / 1024).toFixed(1)} GB`;
  if (context.memoryFreeMb !== null) parts.push(`${gb(context.memoryFreeMb)} of memory free`);
  if (context.commitFreeMb !== null) parts.push(`${gb(context.commitFreeMb)} of commit free`);
  if (context.coresUsed !== null) parts.push(`${context.coresUsed.toFixed(1)}${context.cores === null ? "" : ` of ${context.cores}`} cores in use`);
  if (context.tracedPerMinute !== null) parts.push(`${Math.round(context.tracedPerMinute).toLocaleString("en-US")} traced starts a minute`);
  if (context.busiestDrive) parts.push(`the drive ${context.busiestDrive.mount} busy for ${Math.round(context.busiestDrive.busyPercent)} % of the time`);
  return parts.length === 0 ? "" : ` In that minute: ${parts.join(", ")}.`;
}

/**
 * This function gives the text of the cause of a slow step (H199). The writer found the cause, and the row has it. A row of
 * an older version has no cause. The largest part of its lag then names it: the late message, the wait in the reader or the
 * commit. The samples of the minute tell the state of the system.
 */
export function slowStepCause(step: SlowStep, context: SlowStepContext | null = null): SlowCause {
  const state = contextText(context);
  if (step.kind === "checkpoint") {
    return { kind: "checkpoint", text: `The copy of the WAL took ${msText(step.ms)} for ${(step.frames ?? 0).toLocaleString("en-US")} pages.${state}` };
  }
  if (step.kind === "prune") {
    const rows = (step.starts ?? 0) + (step.exits ?? 0);
    return { kind: "prune", text: `The prune took ${msText(step.ms)} for ${rows.toLocaleString("en-US")} rows and ${(step.texts ?? 0).toLocaleString("en-US")} texts.${state}` };
  }
  const { kind, ms } = step.causeKind !== null && step.causeMs !== null ? { kind: step.causeKind, ms: step.causeMs } : oldCause(step);
  const lag = step.lagMs === null ? "" : ` of the lag of ${msText(step.lagMs)}`;
  const rows = `${step.starts ?? 0} starts, ${step.exits ?? 0} exits and ${step.texts ?? 0} new texts`;
  const commit = `${msText(ms)} of the commit of ${msText(step.ms)}`;
  const behind = (what: string): string => `The rows waited behind ${what}: ${msText(ms)}${lag} passed in it.`;
  const texts: Readonly<Record<Exclude<SlowCauseKind, "checkpoint" | "prune">, string>> = {
    "commit-lock": `The commit waited for the write lock of the file: ${commit}, for ${rows}.`,
    "commit-rows": `The write of the rows was slow: ${commit}, for ${rows}.`,
    "commit-sync": `The sync to the disk was slow: ${commit}, for ${rows}.`,
    "behind-commit": behind("an earlier commit"),
    "behind-checkpoint": behind("a copy of the WAL"),
    "behind-prune": behind("a prune"),
    "late-message": `The message of the job came late: ${msText(ms)}${lag} passed before the reader got it.`,
    queued: `The rows waited in the reader: ${msText(ms)}${lag} passed before the commit started.`,
    "slow-commit": `The commit itself was slow: ${msText(ms)}${lag}, for ${rows}.`,
  };
  const text = kind === "checkpoint" || kind === "prune" ? texts["slow-commit"] : texts[kind];
  return { kind, text: `${text}${state}` };
}

/** This function gives the cause of a commit of an older version, from the parts of its lag. */
function oldCause(step: SlowStep): CauseShare {
  const parts: readonly CauseShare[] = [
    { kind: "late-message", ms: step.messageLagMs ?? 0 },
    { kind: "queued", ms: step.queuedMs ?? 0 },
    { kind: "slow-commit", ms: step.ms },
  ];
  return parts.reduce((largest, part) => (part.ms > largest.ms ? part : largest));
}

/** One line of a ranking: a text and its starts. */
export interface RankedStarter {
  readonly text: string | null;
  readonly starts: number;
  readonly perMinute: number;
}

/** The ranking of the starters over a time. */
export interface StartRanking {
  /** The start and the end of the time that the ranking covers. */
  readonly from: number;
  readonly to: number;
  readonly starts: number;
  readonly perMinute: number;
  /** The top images. */
  readonly images: readonly RankedStarter[];
  /** The top command lines of the parents. */
  readonly parents: readonly RankedStarter[];
  /** The starts that got a pid that a traced process left less than 1 s before, and the starts with a reuse under 60 s. */
  readonly reusedUnder1s: number;
  readonly reusedUnder60s: number;
  /** The adoptions in the time. They are no starts, so the ranking does not count them. */
  readonly adopted: number;
  /** The top pairs of a child program and its parent program. */
  readonly pairs: readonly RankedPair[];
  /** Each known wasteful pair (`KNOWN_WASTE_PAIRS`), with its starts and the top callers of its parent. */
  readonly waste: readonly WasteFinding[];
}

/** The pairs read this time before the ranking too, so a parent that started before the time stays known. */
export const START_LOG_PAIR_LOOKBACK_MS = 600_000;
/** The most callers of each known wasteful pair in a ranking. */
const WASTE_CALLERS = 10;

/**
 * This function counts the pairs of a child program and its parent program from `from` to the newest row. It reads the
 * starts and the exits in the order of time, so a pid that a different process got later is not a parent.
 */
function rankPairs(db: DatabaseSync, from: number, minutes: number, top: number): { readonly pairs: RankedPair[]; readonly waste: WasteFinding[] } {
  const counter = new PairCounter<number>();
  const text = textReader(db);
  walkRows(
    db,
    from - START_LOG_PAIR_LOOKBACK_MS,
    (row) => counter.start({ ...row, image: row.image === null ? null : text(row.image), adopted: row.adopted === 1 }, row.at >= from),
    (exit) => counter.exit(exit.pid, exit.created),
  );
  return counter.result(minutes, top, text, Math.min(top, WASTE_CALLERS));
}

/** A start row with the ids of its texts, as `walkRows` gives it. */
interface WalkedStart {
  readonly at: number;
  readonly pid: number;
  readonly ppid: number | null;
  readonly created: string | null;
  readonly image: number | null;
  readonly command: number | null;
  readonly parentCommand: number | null;
  readonly owner: number | null;
  readonly adopted: number;
}

/** This function gives a reader of the texts of the log by their ids. It reads each text one time. */
function textReader(db: DatabaseSync): (id: number) => string | null {
  const textOf = db.prepare("SELECT text FROM texts WHERE id = ?");
  const texts = new Map<number, string | null>();
  return (id) => {
    if (!texts.has(id)) texts.set(id, (textOf.get(id) as { text: string } | undefined)?.text ?? null);
    return texts.get(id) ?? null;
  };
}

/** This function gives each start and each exit from `since` to the newest row, in the order of time. */
function walkRows(db: DatabaseSync, since: number, onStart: (row: WalkedStart) => void, onExit: (exit: { readonly pid: number; readonly created: string | null }) => void): void {
  // A file of an older version has no owner on its rows.
  const owner = hasColumn(db, "starts", "holder") ? "holder" : "NULL";
  const starts = db
    .prepare(
      `SELECT at, pid, ppid, CAST(created AS TEXT) AS created, image, command, parent_command AS parentCommand, ${owner} AS owner, ${adoptedSql("")} AS adopted
       FROM starts WHERE rowid >= ? ORDER BY rowid`,
    )
    .iterate(firstRowFrom(db, "starts", since)) as Iterator<WalkedStart>;
  const exits = db
    .prepare("SELECT at, pid, CAST(created AS TEXT) AS created FROM exits WHERE rowid >= ? ORDER BY rowid")
    .iterate(firstRowFrom(db, "exits", since)) as Iterator<{ at: number; pid: number; created: string | null }>;
  let start = starts.next();
  let exit = exits.next();
  while (start.done !== true) {
    // At the same time, a start comes first: a parent can end just after it starts a child.
    if (exit.done !== true && exit.value.at < start.value.at) {
      onExit(exit.value);
      exit = exits.next();
      continue;
    }
    onStart(start.value);
    start = starts.next();
  }
  exits.return?.();
}

/**
 * This function gives the starts of each owner of the last `spanMs` before the newest row, against the budget of starts a
 * minute. It leaves out the starts of the harness (`OwnerStartCounter`). It gives `null` for a log with no row.
 */
export function ownerStartBudget(db: DatabaseSync, spanMs: number, budget?: number): OwnerStartReport | null {
  const span = startLogSpan(db);
  if (span.to === null || span.from === null) return null;
  const from = Math.max(span.from, span.to - spanMs);
  const text = textReader(db);
  const counter = new OwnerStartCounter<number>(from, text);
  walkRows(
    db,
    from - START_LOG_PAIR_LOOKBACK_MS,
    (row) => counter.start({ ...row, image: row.image === null ? null : text(row.image), adopted: row.adopted === 1 }),
    (exit) => counter.exit(exit.pid, exit.created),
  );
  return counter.result(span.to, budget);
}

/**
 * This function ranks the starters of the last `spanMs` before the newest row. It gives the top `top` starts in one
 * minute by image and by the command line of the parent. It also gives the top pairs of a program and its parent
 * program, and each known wasteful pair. An adoption is no start.
 */
export function rankStarters(db: DatabaseSync, spanMs: number, top = 20): StartRanking | null {
  const span = startLogSpan(db);
  if (span.to === null || span.from === null) return null;
  const to = span.to;
  const from = Math.max(span.from, to - spanMs);
  const first = firstRowFrom(db, "starts", from);
  const minutes = Math.max(1, to - from) / 60_000;
  const rate = (count: number): number => Math.round((count / minutes) * 10) / 10;
  const adopted = adoptedSql("");
  const totals = db.prepare(
    `SELECT sum(NOT ${adopted}) AS n, sum(NOT ${adopted} AND reuse_ms IS NOT NULL AND reuse_ms < 1000) AS fast,
       sum(NOT ${adopted} AND reuse_ms IS NOT NULL) AS reused, sum(${adopted}) AS adopted FROM starts WHERE rowid >= ?`,
  ).get(first) as { n: number | null; fast: number | null; reused: number | null; adopted: number | null };
  const rank = (column: "image" | "parent_command"): RankedStarter[] =>
    (
      db.prepare(
        `SELECT t.text AS text, r.n AS n FROM (SELECT ${column} AS id, count(*) AS n FROM starts WHERE rowid >= ? AND NOT ${adopted} GROUP BY ${column} ORDER BY n DESC LIMIT ?) r
         LEFT JOIN texts t ON t.id = r.id ORDER BY r.n DESC`,
      ).all(first, top) as { text: string | null; n: number }[]
    ).map((row) => ({ text: row.text, starts: row.n, perMinute: rate(row.n) }));
  return {
    from,
    to,
    starts: totals.n ?? 0,
    perMinute: rate(totals.n ?? 0),
    images: rank("image"),
    parents: rank("parent_command"),
    reusedUnder1s: totals.fast ?? 0,
    reusedUnder60s: totals.reused ?? 0,
    adopted: totals.adopted ?? 0,
    ...rankPairs(db, from, minutes, top),
  };
}

/** The program names of a node start: the file name of its image, in lower case. */
const NODE_IMAGES: ReadonlySet<string> = new Set(["node", "node.exe"]);

/** The starts whose command line holds a text, over a time (`matchStarts`). */
export interface StartMatch {
  /** The starts of `node` or `node.exe` whose command line holds the text. */
  readonly node: number;
  /** All the starts whose command line holds the text. */
  readonly all: number;
  /** The time that the count covers: from the later of `from` and the oldest start of the log, to `to`. */
  readonly from: number;
  readonly to: number;
}

/**
 * This function counts the starts from `from` to `to` whose command line holds `text`, and the node starts among them.
 * The match is case-sensitive. An adoption is no start, so it does not count.
 *
 * - The search first finds the texts that hold `text`. Then it counts the starts of those texts by their image, so the
 *   file name of each image is read one time.
 */
export function matchStarts(db: DatabaseSync, text: string, from: number, to: number): StartMatch {
  const first = firstRowFrom(db, "starts", from);
  const rows = db
    .prepare(
      `SELECT i.text AS image, count(*) AS n FROM starts s LEFT JOIN texts i ON i.id = s.image
       WHERE s.rowid >= ? AND s.at <= ? AND NOT ${adoptedSql("s.")} AND s.command IN (SELECT id FROM texts WHERE instr(text, ?) > 0)
       GROUP BY s.image`,
    )
    .all(first, to, text) as { image: string | null; n: number }[];
  let node = 0;
  let all = 0;
  for (const row of rows) {
    all += row.n;
    if (NODE_IMAGES.has(imageName(row.image) ?? "")) node += row.n;
  }
  const oldest = (db.prepare("SELECT min(at) AS at FROM starts").get() as { at: number | null }).at;
  return { node, all, from: oldest === null ? from : Math.min(to, Math.max(from, oldest)), to };
}

/**
 * The starts of one UTC day by one owner of `headroom status`, one program of the parent and one program.
 *
 * - The holder is the owner of `headroom status`, for example `session:client` (`StartOwner`). The book of the trace
 *   decides it in the daemon: the holder of a lease, or the owner of the process tree.
 * - The owner is the program of the parent. It is the file name of the program in the command line of the parent, in
 *   lower case, with no `.exe` (`commandProgram`). The program, not the full command line, keeps the table small.
 */
export interface DailyStarts {
  /** The UTC day, for example "2026-12-05". */
  readonly day: string;
  /**
   * The owner of `headroom status`, or `null` when the row has none. A row of an older version has none. A row also has
   * none when its daemon stopped before the owner came.
   */
  readonly holder: string | null;
  /** The owner kind of the holder, for example `session`, or `null` with no holder. */
  readonly holderKind: string | null;
  /** The program of the parent, or `null` when the trace did not read the command line of the parent. */
  readonly owner: string | null;
  /** The full path of the program, or `null` when the trace did not read it. */
  readonly image: string | null;
  readonly starts: number;
}

/** The starts of one UTC day by the program of the parent and the program, over all the holders (`dailyByProgram`). */
export type DailyProgramStarts = Omit<DailyStarts, "holder" | "holderKind">;

/** The starts of one UTC day by one owner of `headroom status`, over all the programs (`dailyByHolder`). */
export type DailyHolderStarts = Pick<DailyStarts, "day" | "holder" | "holderKind" | "starts">;

/** This function gives a text for an order: `null` comes first, as "". */
const orderText = (value: string | null): string => value ?? "";

/**
 * This function gives the starts of each UTC day of the last `days` days to the day of `now`, by holder, owner and
 * program. An adoption is no start.
 *
 * - A count of a day is the sum of the counts of `daily_starts` and the start rows of the day that the log still has.
 *   A prune deletes a row in the transaction that counts it, so no row counts two times.
 * - The rows come by day, then the most starts first.
 * - A file of an older version has no table `daily_starts`: it gives the rows of the log only. A file before step 6 has
 *   no holder: its rows have the holder `null`.
 */
export function dailyStarts(db: DatabaseSync, days: number, now: number = Date.now()): DailyStarts[] {
  const fromDay = dayOf(now - (Math.max(1, Math.floor(days)) - 1) * DAY_MS);
  const toDay = dayOf(now);
  const counts = countByDay(db, firstRowFrom(db, "starts", Date.parse(`${fromDay}T00:00:00Z`)), Number.MAX_SAFE_INTEGER);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'daily_starts'").get() !== undefined) {
    const holder = hasColumn(db, "daily_starts", "holder") ? "holder, holder_kind" : "'' AS holder, '' AS holder_kind";
    const rolled = db.prepare(`SELECT day, ${holder}, owner, image, starts FROM daily_starts WHERE day >= ? AND day <= ?`).all(fromDay, toDay) as {
      day: string;
      holder: string;
      holder_kind: string;
      owner: string;
      image: string;
      starts: number;
    }[];
    for (const row of rolled) {
      const key = [row.day, row.holder, row.holder_kind, row.owner, row.image].join("\u0000");
      counts.set(key, (counts.get(key) ?? 0) + row.starts);
    }
  }
  const rows: DailyStarts[] = [];
  const known = (value: string): string | null => (value === "" ? null : value);
  for (const [key, starts] of counts) {
    const [day = "", holder = "", kind = "", owner = "", image = ""] = key.split("\u0000");
    if (day < fromDay || day > toDay) continue;
    rows.push({ day, holder: known(holder), holderKind: holder === "" ? null : known(kind), owner: known(owner), image: known(image), starts });
  }
  return rows.sort(
    (a, b) =>
      a.day.localeCompare(b.day) ||
      b.starts - a.starts ||
      orderText(a.holder).localeCompare(orderText(b.holder)) ||
      orderText(a.owner).localeCompare(orderText(b.owner)) ||
      orderText(a.image).localeCompare(orderText(b.image)),
  );
}

/**
 * This function gives the first UTC day with a count of the log, or `null` when the log has no count. The day comes from
 * the start rows and from the table `daily_starts`. The log did not measure a day before it.
 */
export function firstDailyDay(db: DatabaseSync): string | null {
  const at = (db.prepare("SELECT min(at) AS at FROM starts").get() as { at: number | null }).at;
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'daily_starts'").get() !== undefined;
  const rolled = table ? (db.prepare("SELECT min(day) AS day FROM daily_starts").get() as { day: string | null }).day : null;
  const days = [at === null ? null : dayOf(at), rolled].filter((day) => day !== null).sort();
  return days[0] ?? null;
}

/** The starts of one program by one owner of `headroom status` in a window (`programStarts`). */
export type ProgramOwnerStarts = Pick<DailyStarts, "holder" | "holderKind" | "starts">;

/**
 * This function gives the starts of one program from the time `from`, by the owner of `headroom status`. An adoption is no
 * start. The name has no folder and no `.exe`: `gh` counts `C:\\Program Files\\GitHub CLI\\gh.exe`. The most starts come first.
 */
export function programStarts(db: DatabaseSync, program: string, from: number): ProgramOwnerStarts[] {
  const holder = hasColumn(db, "starts", "holder") ? "holder, holder_kind" : "NULL AS holder, NULL AS holder_kind";
  const groups = db
    .prepare(
      `SELECT h.text AS holder, g.holder_kind AS kind, i.text AS image, g.n AS n FROM (
         SELECT ${holder}, image, count(*) AS n FROM starts
         WHERE rowid >= ? AND at >= ? AND NOT ${adoptedSql("")} GROUP BY holder, holder_kind, image
       ) g LEFT JOIN texts h ON h.id = g.holder LEFT JOIN texts i ON i.id = g.image`,
    )
    .all(firstRowFrom(db, "starts", from), from) as { holder: string | null; kind: string | null; image: string | null; n: number }[];
  const sums = new Map<string | null, ProgramOwnerStarts>();
  for (const group of groups) {
    if (group.image === null || imageName(group.image)?.replace(/\.exe$/, "") !== program) continue;
    const before = sums.get(group.holder);
    sums.set(group.holder, { holder: group.holder, holderKind: before?.holderKind ?? group.kind, starts: (before?.starts ?? 0) + group.n });
  }
  return [...sums.values()].sort((a, b) => b.starts - a.starts || orderText(a.holder).localeCompare(orderText(b.holder)));
}

/**
 * This function adds the starts of the rows with the same key. It gives each sum once, with the first row of its key.
 * The key holds no NUL, so the parts of the key join with NUL.
 */
function sumBy<T>(rows: readonly DailyStarts[], key: (row: DailyStarts) => readonly (string | null)[], shape: (row: DailyStarts, starts: number) => T): T[] {
  const sums = new Map<string, { readonly row: DailyStarts; readonly starts: number }>();
  for (const row of rows) {
    const id = key(row).map(orderText).join("\u0000");
    const before = sums.get(id);
    sums.set(id, { row: before?.row ?? row, starts: (before?.starts ?? 0) + row.starts });
  }
  return [...sums.values()].map((each) => shape(each.row, each.starts));
}

/**
 * This function adds the rows of `dailyStarts` over the holders: the starts of each day by the program of the parent and
 * the program. The rows come by day, then the most starts first.
 */
export function dailyByProgram(rows: readonly DailyStarts[]): DailyProgramStarts[] {
  return sumBy(rows, (row) => [row.day, row.owner, row.image], (row, starts): DailyProgramStarts => ({ day: row.day, owner: row.owner, image: row.image, starts })).sort(
    (a, b) => a.day.localeCompare(b.day) || b.starts - a.starts || orderText(a.owner).localeCompare(orderText(b.owner)) || orderText(a.image).localeCompare(orderText(b.image)),
  );
}

/**
 * This function adds the rows of `dailyStarts` over the programs: the starts of each day by the owner of `headroom
 * status`. The rows come by day, then the most starts first. These sums have the harness starts in them. The budget of each
 * owner leaves them out, so it reads the rows of the log (`ownerStartBudget`).
 */
export function dailyByHolder(rows: readonly DailyStarts[]): DailyHolderStarts[] {
  return sumBy(
    rows,
    (row) => [row.day, row.holder, row.holderKind],
    (row, starts): DailyHolderStarts => ({ day: row.day, holder: row.holder, holderKind: row.holderKind, starts }),
  ).sort((a, b) => a.day.localeCompare(b.day) || b.starts - a.starts || orderText(a.holder).localeCompare(orderText(b.holder)) || orderText(a.holderKind).localeCompare(orderText(b.holderKind)));
}
