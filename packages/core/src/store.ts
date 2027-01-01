/**
 * The store of headroom: one SQLite file in WAL mode, through `node:sqlite`.
 *
 * It keeps the leases, the capacity of the configured pools and one memory sample each minute. It also keeps
 * the memory and the written MB of each owner each minute. It also keeps the level of each resource instance each minute,
 * the snapshots of the pool tags, the settings and the sleeps of the computer. It removes the samples that are older than the retention.
 * It also keeps the owner record of each live process that is older than one minute (H48).
 */

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { parseNight } from "./night.ts";
import { addMissingColumns, migrate, openDatabase, syncedTransaction, transaction, type Migration } from "@mark1russell7/sqlite";
import { sqliteTrace } from "@mark1russell7/sqlite/otel";
import { alertRulesOf, type AlertRules } from "./alerts.ts";
import { isActive, type GivenBack, type Lease, type LeaseDiskCap, type LeaseState, type Loan, type LeasePeak, type PeakChanges, type PeakRecord, type ProgramStarts } from "./broker.ts";
import { CANARY_HOLDER } from "./canary.ts";
import type { CounterRow, ProcessReads } from "./counters.ts";
import type { JobUsage, Measurement } from "./resources.ts";
import type { MemoryPeak, PeakKind, PeakPoint, PeakSummary } from "./memory-peaks.ts";
import { expiryRecordsOf, type ExpiryRecords } from "./expiry.ts";
import { DEFAULT_HEALTH } from "./services.ts";
import { BATTERY_FLOOR_DEFAULT, type LeaseConditions, type UnmetCondition } from "./conditions.ts";
import { CPU_RESERVE_DEFAULT } from "./cpu.ts";
import { AWAY_AFTER_DEFAULT_MS, BUSY_WAIT_DEFAULT_MS, PRESENT_RESERVE_DEFAULT } from "./presence.ts";
import { RECORDS_MAX, type ProcessRecord, type RecordChanges } from "./orphans.ts";
import { driveRatingsOf, type DriveRatings } from "./disk-speed.ts";
import { outsideBudgetsOf, type OutsideBudgetSettings } from "./outside-budget.ts";
import { personHoldersOf } from "./person.ts";
import { safeStopImagesOf, type SafeStopOutcome, type SafeStopRecord } from "./safe-stop.ts";
import type { SafeStopListChange } from "./safe-stop-list.ts";
import type { ReapAction, ReapEntry, ShadowMatch, ShadowRow, ShadowTally, ShadowVerdict, StdoutKind } from "./reap.ts";
import { AUTO_DRAIN_DEFAULT_MB, parseDrain, type Drain } from "./reboot.ts";
import { HOLD_GROWTHS_KEPT } from "./long-hold.ts";
import { KIND_PEAKS_KEPT, KIND_RUN_MIN_MS, runKind } from "./young-hold.ts";
import type { MeasuredRun } from "./peak-floor.ts";
import type { CapHistory } from "./cap-replay.ts";
import { ioWindow, type IoWindow } from "./io-owners.ts";
import type { GitCounts, GitStarts } from "./git-callers.ts";
import { bytesOfTable, LEASE_USE_ROW_BYTES, type LeaseUseRow, type LeaseUseTable } from "./lease-use.ts";
import type { OpenFilesRow } from "./open-files.ts";
import type { PoolLease, PoolMemorySample, UsePoint } from "./pool-replay.ts";
import { grantPolicyOf, type GrantPolicy } from "./pool.ts";
import { guessedStartOf, type GuessedStartRule } from "./guessed-start.ts";
import { queueEngineOf, type QueueEngine } from "./queue-engine.ts";
import type { GrantGateEntry, GrantNumber } from "./grant-number.ts";
import type { RoomState } from "./room-grant.ts";
import type { RoomSharesState } from "./room-shares.ts";
import type { FloorRefusal } from "./floor-week.ts";
import { redactCommand } from "./redact.ts";
import { averageRate, SPAWN_HEAVY_DEFAULT, SPAWN_RUNS, windowStartRate, type RunStarts, type SpawnClass } from "./spawn.ts";
import { FIRST_RUNS, startCapOf, startRateRuleOf, type StartCap, type StartCapHold, type StartCapHoldOutcome, type StartRateRule } from "./start-cap.ts";
import { isWaitCause, type LeaseWait, type WaitCause } from "./wait-causes.ts";
import { RECENT_STARTS_SAMPLE, type RatePoint } from "./starts.ts";
import { TRACE_HOLD_KINDS, traceKindsOf } from "./trace.ts";
import type { PastRun } from "./past-runs.ts";
import { FIT_RUNS, isJobKind, KIND_RUNS, PEAK_RUNS, type JobKey, type MemoryPrediction, type Rung, type RunEstimate, type RunSource } from "./predict.ts";
import { MEMORY, type Amounts, type McpServerSpec, type OwnerKind, type OwnerUsage, type PoolTag, type SessionLoad, type SystemMemory } from "./types.ts";
import type { FolderHolder } from "./worktree-finished.ts";

/** One stored memory sample. */
export interface MemoryRow extends SystemMemory {
  readonly at: number;
  /** The load of the session at the sample, when the sample has it. */
  readonly processes?: number | null;
  readonly userObjects?: number | null;
  readonly gdiObjects?: number | null;
}

/** One stored owner sample. */
export interface OwnerRow extends OwnerUsage {
  readonly at: number;
  /** The MB that the owner wrote in the minute before the sample (H20). A row of an older version has none. */
  readonly writeMb?: number | undefined;
  /** The MB that the owner read in the minute before the sample (H66). A row of an older version has none. */
  readonly readMb?: number | undefined;
}

/** One stored process that read much in one minute (H66). */
export interface ReaderRow extends ProcessReads {
  readonly at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS leases (
  id TEXT PRIMARY KEY, holder TEXT NOT NULL, job TEXT NOT NULL, amounts TEXT NOT NULL,
  priority INTEGER NOT NULL, pid INTEGER, ttl_ms INTEGER NOT NULL, state TEXT NOT NULL,
  requested_at INTEGER NOT NULL, granted_at INTEGER, ended_at INTEGER, heartbeat_at INTEGER NOT NULL, reason TEXT,
  peak_mb REAL
);
CREATE INDEX IF NOT EXISTS leases_state ON leases (state);
CREATE TABLE IF NOT EXISTS pools (name TEXT PRIMARY KEY, capacity REAL NOT NULL);
CREATE TABLE IF NOT EXISTS mcp_servers (name TEXT PRIMARY KEY, spec TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memory (
  at INTEGER PRIMARY KEY, total_mb INTEGER, available_mb INTEGER, commit_mb INTEGER,
  commit_limit_mb INTEGER, kernel_paged_mb INTEGER, kernel_nonpaged_mb INTEGER,
  processes INTEGER, user_objects INTEGER, gdi_objects INTEGER
);
CREATE TABLE IF NOT EXISTS owners (
  at INTEGER NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL,
  private_mb INTEGER, working_mb INTEGER, processes INTEGER, write_mb REAL, read_mb REAL, PRIMARY KEY (at, owner)
);
CREATE TABLE IF NOT EXISTS readers (
  at INTEGER NOT NULL, pid INTEGER NOT NULL, name TEXT NOT NULL, owner TEXT NOT NULL, read_mb REAL NOT NULL, PRIMARY KEY (at, pid)
);
CREATE TABLE IF NOT EXISTS pool_tags (
  at INTEGER NOT NULL, tag TEXT NOT NULL, nonpaged_mb REAL, paged_mb REAL, PRIMARY KEY (at, tag)
);
CREATE TABLE IF NOT EXISTS resource_samples (
  at INTEGER NOT NULL, id TEXT NOT NULL, capacity REAL, used REAL, free REAL, PRIMARY KEY (at, id)
);
CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sleeps (from_at INTEGER PRIMARY KEY, to_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS process_owners (
  pid INTEGER NOT NULL, created INTEGER NOT NULL, owner TEXT NOT NULL, command TEXT, first_seen INTEGER NOT NULL, PRIMARY KEY (pid, created)
);
`;

/**
 * The tables of the memory peaks of the large processes and containers in each minute (H62 part 5). Step 8 makes them. A
 * holder keeps its command in one row of `peak_holders`, not in each minute. The records of the owners drop a process
 * at its end, so the peaks keep their own commands.
 */
const PEAKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_peaks (
  at INTEGER NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, owner TEXT, pid INTEGER, created INTEGER,
  lease TEXT, peak_mb REAL NOT NULL, PRIMARY KEY (at, kind, key)
);
CREATE INDEX IF NOT EXISTS memory_peaks_key ON memory_peaks (kind, key, at);
CREATE TABLE IF NOT EXISTS peak_holders (
  kind TEXT NOT NULL, key TEXT NOT NULL, command TEXT, last_at INTEGER NOT NULL, PRIMARY KEY (kind, key)
);
`;

/**
 * The steps of the schema (@mark1russell7/sqlite). The user_version of a file is the count of its steps. Each change
 * of the schema is a new step at the end. Do not change a step that a file can have.
 */
const MIGRATIONS: readonly Migration[] = [
  // The baseline. A file of a version before the migrations has the user_version 0 and the tables of its version. The
  // step makes the tables that are not there and adds the columns that an older version did not have.
  (db) => {
    db.exec(SCHEMA);
    addMissingColumns(db, "leases", {
      peak_mb: "REAL", usage: "TEXT", // the peak memory and the use of a lease
      exit_code: "INTEGER", signal: "TEXT", log: "TEXT", // the exit and the log of a job (H26)
      processes: "INTEGER", // the processes that a job started (H29)
      peak_starts_per_min: "REAL", spawn: "TEXT", // the peak starts and the spawn class of a job (H47)
      conditions: "TEXT", conditions_met_at: "INTEGER", unmet: "TEXT", // the conditions of a lease (H31)
      cpu_cap: "REAL", peak_cores: "REAL", // the CPU cap and the peak cores of a lease (H23)
      peak_gpu_mb: "REAL", // the peak GPU memory of a lease (H36)
      cancelled_by: "TEXT", // who cancelled a waiting lease (headroom cancel)
    });
    db.exec("CREATE INDEX IF NOT EXISTS leases_job ON leases (job, requested_at)");
    addMissingColumns(db, "memory", { processes: "INTEGER", user_objects: "INTEGER", gdi_objects: "INTEGER" });
    addMissingColumns(db, "owners", { write_mb: "REAL", read_mb: "REAL" }); // the writes (H20) and the reads (H66) of an owner
  },
  // H182: the parent ID, the start of the parent and the session of each owner record. An older record gets the name of
  // its session from its owner `session:<name>`, because the owner came from the same session file. Its parent stays 0
  // until the next read while the parent runs.
  (db) => {
    addMissingColumns(db, "process_owners", { ppid: "INTEGER", parent_created: "INTEGER", session: "TEXT", session_id: "TEXT" });
    db.exec("UPDATE process_owners SET session = substr(owner, 9) WHERE session IS NULL AND owner LIKE 'session:%'");
  },
  // H183: the shadow log of the automatic reap rule, and the log of `headroom reap <pid>`.
  (db) => {
    db.exec(REAP_SCHEMA);
  },
  // H78: the key of each lease from the client, and the predictions at its request.
  (db) => {
    db.exec(KEYS_SCHEMA);
  },
  // H186: each stored command line and each stored name of a job gets a mark in place of each secret. A new text gets the
  // mark before the store keeps it, so this step changes only the rows of an older version.
  (db) => {
    redactStoredCommands(db);
  },
  // H203: the log of the refusals of the gate of long native paths, for a count of the refusals of each session.
  (db) => {
    db.exec(REFUSAL_SCHEMA);
  },
  // H62: the folder of the job of each lease. The rules of the containers read it.
  (db) => {
    addMissingColumns(db, "leases", { folder: "TEXT" });
  },
  // H62 part 5: the memory peaks of the large processes and containers in each minute.
  (db) => {
    db.exec(PEAKS_SCHEMA);
  },
  // H215: the floor of each keyed lease at its request, and the reason of a lease below its floor. The index serves the
  // read of the last run of a signature.
  (db) => {
    addMissingColumns(db, "lease_keys", { floor_mb: "REAL", below_peak: "TEXT" });
    db.exec("CREATE INDEX IF NOT EXISTS lease_keys_command ON lease_keys (command)");
  },
  // H219: the time limit of a job that can borrow, and the loan of its lease. A restart keeps each loan with its end.
  (db) => {
    addMissingColumns(db, "leases", { loan_ms: "INTEGER", loan: "TEXT" });
  },
  // H233: the stated start budget of a lease, from `headroom run --starts N`.
  (db) => {
    addMissingColumns(db, "leases", { start_budget: "INTEGER" });
  },
  // h290: the lease of the outer job. A restart keeps the link, so an inner lease does not wait behind the queue again.
  (db) => {
    addMissingColumns(db, "leases", { parent: "TEXT" });
  },
  // H294: the record of each hold of the start cap, with its wait and how it ended.
  (db) => {
    db.exec(CAP_HOLDS_SCHEMA);
  },
  // h289: the measured peak of each id of each granted lease, the time of its first measure and the peaks of the slots of its
  // recent window (h232). A restart reads them again.
  (db) => {
    db.exec(LEASE_PEAKS_SCHEMA);
  },
  // h305: the claim of a lease. A restart keeps it, so an inner job in the claim does not wait after the restart.
  (db) => {
    addMissingColumns(db, "leases", { claim: "REAL" });
  },
  // h308: the largest growth of each long lease after its long mark, and the growths of the leases that ended. The margin
  // of the long holds comes from them.
  (db) => {
    addMissingColumns(db, "lease_peaks", { growth: "REAL" });
    db.exec(HOLD_GROWTHS_SCHEMA);
  },
  // h321: the mark of a detached job. A restart keeps it, so the end of the outer lease does not end the job after the restart.
  (db) => {
    addMissingColumns(db, "leases", { detached: "INTEGER" });
  },
  // The records of the safe stop: each stop of a listed program that filled the memory with its handles.
  (db) => {
    db.exec(SAFE_STOP_SCHEMA);
  },
  // The numbers of the decisions: the number of the last decision on each lease, the epoch of the broker and the last
  // applied number of each source of a box.
  (db) => {
    addMissingColumns(db, "leases", { number_epoch: "INTEGER", number_seq: "INTEGER" });
    db.exec(GRANT_NUMBERS_SCHEMA);
  },
  // The processes with the most open files at each 5 minutes.
  (db) => {
    db.exec(OPEN_FILES_SCHEMA);
  },
  // The measured use of each granted lease at each minute.
  (db) => {
    db.exec(LEASE_USE_SCHEMA);
  },
  // The time that a job waited before its request, and the amounts that a granted lease gave back while its job waits. A
  // restart keeps both, so the job keeps its place and the amounts do not count again.
  (db) => {
    addMissingColumns(db, "leases", { waited_ms: "INTEGER", gave_back: "TEXT" });
  },
  // The time that each lease waited, by cause.
  (db) => {
    db.exec(LEASE_WAITS_SCHEMA);
  },
  // The count of the checks of the gate of long native paths, for a rate of the refusals of each session.
  (db) => {
    db.exec(NATIVE_CHECKS_SCHEMA);
  },
  // H218: the refusals of the floor of a command. A refused request has no lease, so this table is its only record.
  (db) => {
    db.exec(FLOOR_REFUSALS_SCHEMA);
  },
  // The verdict on each case of the shadow log, and the time of a stop by the automatic reap. The gate reads them.
  (db) => {
    addMissingColumns(db, "reap_shadow", { verdict: "TEXT", verdict_by: "TEXT", verdict_at: "INTEGER", auto_at: "INTEGER" });
  },
  // The work item of a lease. A restart keeps it, so a waiting lease keeps its class in the queue.
  (db) => {
    addMissingColumns(db, "leases", { item: "TEXT" });
  },
  // The kind of each lease, and the own peaks of the ended leases of each kind. The young holds of a kind come from them.
  // The step fills them from the keyed leases of the file, so a kind does not wait for new runs.
  (db) => {
    addMissingColumns(db, "leases", { kind: "TEXT" });
    db.exec(KIND_PEAKS_SCHEMA);
    fillKinds(db);
  },
  // The place of a job that ended with no run, for its next request, and the command that queues a detached job again.
  (db) => {
    addMissingColumns(db, "leases", { place_at: "INTEGER", requeue: "TEXT" });
  },
  // The starts of a job by program, from the start trace, when its lease ends.
  (db) => {
    addMissingColumns(db, "leases", { programs: "TEXT" });
  },
  // The changes of the list of the safe stop: who, when, the two lists and the ask that approves a new program.
  (db) => {
    db.exec(SAFE_STOP_CHANGES_SCHEMA);
  },
  // The mark of the set of tests of a test job. The start budget of a test job comes only from the runs of its own set.
  (db) => {
    addMissingColumns(db, "lease_keys", { test_set: "TEXT" });
  },
  // H333: the room of this broker from its parent, and the shares of its own boxes.
  (db) => {
    db.exec(ROOMS_SCHEMA);
  },
  // H332: the id of this store with the identity of its file, and the store of each number that the box applied.
  (db) => {
    db.exec(GRANT_STORE_SCHEMA);
    // H333: the part of the memory of an inner lease that its outer leases gave, so a restart does not count it two times.
    addMissingColumns(db, "leases", { chain_mb: "TEXT" });
    addMissingColumns(db, "grant_gate", { store: "TEXT", past_stores: "TEXT" });
  },
  // H37: the cap of the disk rate that the client of a job asked for, and why it is not active.
  (db) => {
    addMissingColumns(db, "leases", { disk_cap: "TEXT" });
  },
  // The git processes of each caller in each hour, from the start trace of Linux.
  (db) => {
    db.exec(GIT_STARTS_SCHEMA);
  },
];

/** The time that the store keeps the git starts of each hour: 14 days. */
export const GIT_STARTS_KEEP_MS: number = 14 * 86_400_000;

/** One hour in ms: the size of a part of the counts of the git starts. */
const GIT_HOUR_MS = 3_600_000;

/** The table of the git processes of each caller in each hour, and the time that the trace counted in each hour. The labels have no argument of a command (`git-callers.ts`). */
const GIT_STARTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS git_starts (
  hour INTEGER NOT NULL, owner TEXT NOT NULL, caller TEXT NOT NULL, nested INTEGER NOT NULL, command TEXT NOT NULL, starts INTEGER NOT NULL,
  PRIMARY KEY (hour, owner, caller, nested, command)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS git_hours (hour INTEGER PRIMARY KEY, ms INTEGER NOT NULL);
`;

/** The table of the refusals of the floor of a command (H218), with the signature of the command. */
const FLOOR_REFUSALS_SCHEMA = `
CREATE TABLE IF NOT EXISTS floor_refusals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, holder TEXT NOT NULL, job TEXT NOT NULL, kind TEXT NOT NULL, repo TEXT,
  filter TEXT, warm INTEGER, command TEXT NOT NULL, stated_mb REAL NOT NULL, floor_mb REAL NOT NULL, peak_mb REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS floor_refusals_at ON floor_refusals (at);
`;

/**
 * The table of the measured use of each granted lease at each memory sample, in whole MB. The key is the table, with no
 * second index, so a row takes approximately 57 bytes (`LEASE_USE_ROW_BYTES`). `leaseUseBytes` gives the size of the table
 * for a count of leases: ten leases that run for 7 days are approximately 100,000 rows and 5.7 MB.
 */
const LEASE_USE_SCHEMA = `
CREATE TABLE IF NOT EXISTS lease_use (
  lease_id TEXT NOT NULL, at INTEGER NOT NULL, mb INTEGER NOT NULL, PRIMARY KEY (lease_id, at)
) WITHOUT ROWID;
`;

/**
 * The runs whose count of starts teaches a budget. A run that failed or got a signal before its first child process did no
 * work. Thus its count of 0 or 1 is not the count of the job.
 */
const COUNTED_STARTS = "l.processes IS NOT NULL AND l.ended_at IS NOT NULL AND NOT (l.processes <= 1 AND (COALESCE(l.exit_code, 0) <> 0 OR l.signal IS NOT NULL))";

/** The table of the processes with the most open files (`open-files.ts`). Each sample has at most 20 rows. */
const OPEN_FILES_SCHEMA = `
CREATE TABLE IF NOT EXISTS open_files (
  at INTEGER NOT NULL, pid INTEGER NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL, files INTEGER NOT NULL,
  owner TEXT NOT NULL, holder TEXT, PRIMARY KEY (at, pid)
);
`;

/**
 * The table of the waits of the leases by cause. The rows of a lease add up to its wait. An open row has the start of its
 * open part in `since`, so a restart of the daemon does not lose the wait before it.
 */
const LEASE_WAITS_SCHEMA = `
CREATE TABLE IF NOT EXISTS lease_waits (
  lease_id TEXT NOT NULL, cause TEXT NOT NULL, ms INTEGER NOT NULL, since INTEGER,
  PRIMARY KEY (lease_id, cause)
) WITHOUT ROWID;
`;

/**
 * The tables of the numbers of the decisions. `grant_epoch` has one row: the epoch of the last start of the broker.
 * `grant_gate` has the last applied number of each source of a box.
 */
const GRANT_NUMBERS_SCHEMA = `
CREATE TABLE IF NOT EXISTS grant_epoch (id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS grant_gate (source TEXT PRIMARY KEY, epoch INTEGER NOT NULL, seq INTEGER NOT NULL);
`;

/**
 * The table of the rooms (H333). The row `own` has the room that the parent of this broker gave it. The row `shares` has the
 * shares of the boxes of this broker. Each value is a JSON text.
 */
const ROOMS_SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (name TEXT PRIMARY KEY, state TEXT NOT NULL);
`;

/** The table of the id of this store (H332). It has one row: the id, and the identity of the file at the last start. */
const GRANT_STORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS grant_store (id INTEGER PRIMARY KEY CHECK (id = 1), store TEXT NOT NULL, file TEXT NOT NULL);
`;

/** The id of a store. `start` tells the state of its file: `kept` for the same file, `new` with no id, `restored` for a copy. */
export interface StoreIdentity {
  readonly id: string;
  readonly start: "kept" | "new" | "restored";
}

/**
 * This function gives the identity of a file: its number in the file system and the time of its creation. A copy of the
 * file has another identity, and a write does not change the identity. A store in memory has no file, so it gives "".
 */
function fileIdentity(path: string): string {
  if (path === ":memory:" || path === "") return "";
  const { ino, birthtimeNs } = statSync(path, { bigint: true });
  return `${ino}:${birthtimeNs}`;
}

/**
 * This function fills the kinds of a file of step 27.
 *
 * - Each keyed lease that waits or runs gets the kind of its key, so its end adds its own peak.
 * - Each released keyed lease with a run of `KIND_RUN_MIN_MS` or more, a peak and no inner lease gives a row of `kind_peaks`.
 *   Its peak is the peak of its job object. With no inner lease, that peak is the own peak of the run.
 * - A lease with an inner lease gives no row, because the peak of its job object has the use of its inner jobs.
 * - A run with a grant before the first lease with a parent gives no row. At that time, the store did not record the
 *   parents, so it cannot tell if the run had inner jobs. The peaks of such runs made the hold of a kind too high.
 * - Only the last `KIND_PEAKS_KEPT` rows of each kind go in.
 */
function fillKinds(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT l.id, l.state, l.peak_mb, l.granted_at, l.ended_at, k.* FROM leases l JOIN lease_keys k ON k.lease_id = l.id
       WHERE l.state IN ('waiting', 'granted')
          OR (l.state = 'released' AND l.peak_mb > 0 AND l.granted_at IS NOT NULL AND l.ended_at - l.granted_at >= ?
              AND l.granted_at >= (SELECT MIN(p.requested_at) FROM leases p WHERE p.parent IS NOT NULL)
              AND l.id NOT IN (SELECT i.parent FROM leases i WHERE i.parent IS NOT NULL))
       ORDER BY l.ended_at, l.id`,
    )
    .all(KIND_RUN_MIN_MS);
  const ended = new Map<string, { readonly id: string; readonly peak: number; readonly runMs: number; readonly endedAt: number }[]>();
  const named = db.prepare("UPDATE leases SET kind = ? WHERE id = ?");
  for (const row of rows) {
    const kind = runKind(toKeyRow(row)?.key);
    if (kind === null) continue;
    const id = String(row["id"]);
    if (row["state"] !== "released") {
      named.run(kind, id);
      continue;
    }
    const endedAt = Number(row["ended_at"]);
    const runs = ended.get(kind) ?? [];
    runs.push({ id, peak: Number(row["peak_mb"]), runMs: endedAt - Number(row["granted_at"]), endedAt });
    ended.set(kind, runs);
  }
  const kept = db.prepare("INSERT OR REPLACE INTO kind_peaks (lease_id, resource, kind, peak, run_ms, ended_at) VALUES (?, ?, ?, ?, ?, ?)");
  for (const [kind, runs] of ended) {
    for (const run of runs.slice(-KIND_PEAKS_KEPT)) kept.run(run.id, MEMORY, kind, run.peak, run.runMs, run.endedAt);
  }
}

/**
 * The table of the own peaks of the ended leases of each kind. Each row is the peak of one id of one lease since
 * its grant, with no inner lease. The store keeps the last `KIND_PEAKS_KEPT` rows of each kind and id.
 */
const KIND_PEAKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS kind_peaks (
  lease_id TEXT NOT NULL, resource TEXT NOT NULL, kind TEXT NOT NULL, peak REAL NOT NULL, run_ms INTEGER NOT NULL, ended_at INTEGER NOT NULL,
  PRIMARY KEY (lease_id, resource)
);
CREATE INDEX IF NOT EXISTS kind_peaks_kind ON kind_peaks (kind, resource, ended_at);
`;

/** The table of the growths of the long leases at their ends (h308). Each row is the largest growth of one id of one lease. */
const HOLD_GROWTHS_SCHEMA = `
CREATE TABLE IF NOT EXISTS hold_growths (
  lease_id TEXT NOT NULL, resource TEXT NOT NULL, growth REAL NOT NULL, ended_at INTEGER NOT NULL,
  PRIMARY KEY (lease_id, resource)
);
CREATE INDEX IF NOT EXISTS hold_growths_ended ON hold_growths (resource, ended_at);
`;

/** The table of the measured peaks of the granted leases (h289). A row goes when its lease loses its grant. */
const LEASE_PEAKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS lease_peaks (
  lease_id TEXT NOT NULL, resource TEXT NOT NULL, peak REAL NOT NULL, since INTEGER NOT NULL, slots TEXT NOT NULL,
  PRIMARY KEY (lease_id, resource)
);
`;

/** The table of the holds of the start cap (H294). A row opens at the first wait for the cap and closes at its end. */
const CAP_HOLDS_SCHEMA = `
CREATE TABLE IF NOT EXISTS start_cap_holds (
  lease_id TEXT PRIMARY KEY, job TEXT NOT NULL, holder TEXT NOT NULL, since INTEGER NOT NULL, until INTEGER, outcome TEXT,
  reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS start_cap_holds_since ON start_cap_holds (since);
`;

/**
 * The one order of the holds of the start cap (H294). The first key is the start of the wait. The next keys are the end,
 * with the open holds last, and the lease id. Two holds can start in the same tick, and the lease ids are random. Thus the order needs all three parts.
 */
const CAP_HOLD_ORDER = "since, until NULLS LAST, lease_id";

/** The table of the refusals of the gate of long native paths (H203). Step 6 of the schema makes it. */
const REFUSAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS native_refusals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, source TEXT NOT NULL, session TEXT, session_id TEXT,
  folder TEXT NOT NULL, nt_length INTEGER NOT NULL, path_limit INTEGER NOT NULL, basis TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS native_refusals_at ON native_refusals (at);
`;

/**
 * The table of the checks of the gate of long native paths. Each row is one session, one source and one UTC day. It has the
 * count of the checks and the count of the refusals among them. A session with no known name has the empty text.
 */
const NATIVE_CHECKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS native_checks (
  day INTEGER NOT NULL, source TEXT NOT NULL, session TEXT NOT NULL, checks INTEGER NOT NULL, refused INTEGER NOT NULL,
  PRIMARY KEY (day, source, session)
);
`;

/** The length of the day of `native_checks`, in ms. A day starts at 00:00 UTC. */
const CHECK_DAY_MS = 86_400_000;

/** One check of the gate of long native paths: a command that runs node in a known folder, and the result of the check. */
export interface NativeCheckEntry {
  readonly at: number;
  readonly source: "hook" | "run";
  /** The name of the session, or `null` when no session is known. */
  readonly session: string | null;
  /** `true`: the gate refused the command. `false`: the command passed. */
  readonly refused: boolean;
}

/** The input of `Engine.recordNativeCheck`. A check with no session name gets the name of the session file with its session ID. */
export interface NativeCheckInput {
  readonly source: "hook" | "run";
  readonly session?: string | null | undefined;
  readonly sessionId: string | null;
  readonly refused: boolean;
}

/** The checks and the refusals of one session from one source, over the days of a range. */
export interface NativeCheckCount {
  readonly session: string | null;
  readonly source: "hook" | "run";
  readonly checks: number;
  readonly refused: number;
  /** The refusals divided by the checks, from 0 to 1. The two counts start at the same time, so older refusals are not in it. */
  readonly rate: number;
  /** The start of the first day and the end of the last day with a check, in ms since the epoch. */
  readonly from: number;
  readonly to: number;
}

/**
 * One refusal of the gate of long native paths (H203). The command ran node in a folder with a native image path over the
 * limit, so it did not start. The row keeps no command line, because a command line can hold a secret.
 */
export interface NativeRefusalEntry {
  readonly at: number;
  /** `hook`: the PreToolUse hook of a session refused a command. `run`: `headroom run` refused its command. */
  readonly source: "hook" | "run";
  /** The name of the session, or `null` when no session is known. */
  readonly session: string | null;
  /** The ID of the session, or `null` when the caller gave none. */
  readonly sessionId: string | null;
  /** The folder of the long path: the folder where the command runs node, or the folder of its lockfile. */
  readonly folder: string;
  /** The length of the NT path of the longest native image. */
  readonly ntLength: number;
  /** The limit of the gate at the refusal. */
  readonly limit: number;
  /** The source of the length: `measured`, `main checkout` or `prior`. */
  readonly basis: string;
}

/**
 * The input of `Engine.recordNativeRefusal` (H203). A refusal with no time gets the time of the engine. A refusal with no
 * session name gets the name of the session file with its session ID.
 */
export type NativeRefusalInput = Omit<NativeRefusalEntry, "at" | "session"> & {
  readonly at?: number | undefined;
  readonly session?: string | null | undefined;
};

/** The refusals of one session from one source in a time range (H203). */
export interface NativeRefusalCount {
  readonly session: string | null;
  readonly source: "hook" | "run";
  readonly refusals: number;
  /** The count of the different folders of the refusals. */
  readonly folders: number;
  /** The longest NT path of the refusals. */
  readonly longest: number;
  readonly firstAt: number;
  readonly lastAt: number;
}

/** The columns that keep a command line or the name of a job (H186). */
export const COMMAND_COLUMNS: readonly (readonly [table: string, column: string])[] = Object.freeze([
  ["process_owners", "command"],
  ["reap_shadow", "command"],
  ["reap_log", "command"],
  ["leases", "job"],
  ["lease_keys", "command"],
  ["lease_keys", "below_peak"],
  ["peak_holders", "command"],
  // H294: the job of each hold of the start cap.
  ["start_cap_holds", "job"],
  ["floor_refusals", "job"],
  ["floor_refusals", "command"],
]);

/**
 * This function puts a mark in place of each secret of the texts of `COMMAND_COLUMNS` (H186). It changes only the rows with
 * a secret, and gives the count of the rows that it changed. It skips a column that the file does not have yet, because a
 * later step of the schema makes it. For example, step 5 runs before step 8 makes `peak_holders`.
 */
export function redactStoredCommands(db: DatabaseSync): number {
  let changed = 0;
  const has = db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?");
  for (const [table, column] of COMMAND_COLUMNS) {
    if (has.get(table, column) === undefined) continue;
    const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
    const rows = db.prepare(`SELECT rowid AS id, ${column} AS text FROM ${table} WHERE ${column} IS NOT NULL`).all() as { id: number; text: string }[];
    for (const row of rows) {
      const redacted = redactCommand(row.text);
      if (redacted === row.text) continue;
      update.run(redacted, row.id);
      changed += 1;
    }
  }
  return changed;
}

/**
 * The table of H78. Step 4 of the schema makes it. Each lease with a key has one row. The index serves the rungs `key`,
 * `repo` and `kind` of the ladder: each rung is a prefix of it.
 */
const KEYS_SCHEMA = `
CREATE TABLE IF NOT EXISTS lease_keys (
  lease_id TEXT PRIMARY KEY, kind TEXT NOT NULL, repo TEXT, lock TEXT, filter TEXT, warm INTEGER, packages INTEGER,
  command TEXT NOT NULL, predicted_mb REAL, rung TEXT NOT NULL, runs INTEGER NOT NULL, predicted_ms REAL, run_from TEXT
);
CREATE INDEX IF NOT EXISTS lease_keys_ladder ON lease_keys (kind, repo, filter, warm, lock);
`;

/** The scope of a read of the keyed runs (H78): the full key, the key without the lockfile, or the kind. */
export type KeyScope = "key" | "repo" | "kind";

/** This function gives the SQL condition and the values of a scope of a key. `IS` compares the `null` fields too. */
function keyWhere(key: JobKey, scope: KeyScope): { readonly where: string; readonly values: (string | number | null)[] } {
  const warm = key.warm === null ? null : key.warm ? 1 : 0;
  if (scope === "kind") return { where: "k.kind = ?", values: [key.kind] };
  if (scope === "repo") return { where: "k.kind = ? AND k.repo IS ? AND k.filter IS ? AND k.warm IS ?", values: [key.kind, key.repo, key.filter, warm] };
  return { where: "k.kind = ? AND k.repo IS ? AND k.filter IS ? AND k.warm IS ? AND k.lock IS ?", values: [key.kind, key.repo, key.filter, warm, key.lock] };
}

/** One row of the table `lease_keys` (H78): the key of a lease and the predictions at its request. */
export interface LeaseKeyRow {
  readonly key: JobKey;
  /** The memory of the ladder at the request, or `null` at the rung `none`. */
  readonly predictedMb: number | null;
  readonly rung: Rung;
  readonly runs: number;
  /** The expected run time at the request, or `null` with no run. */
  readonly predictedMs: number | null;
  readonly runFrom: RunSource | null;
  /** The floor of the signature at the request in MB, or `null` with no floor or for a row before H215. */
  readonly floorMb: number | null;
  /** The reason of a lease below its floor (`--below-peak`), or `null`. */
  readonly belowPeak: string | null;
}

/** The floor of a keyed lease at its request, and the reason of a lease below it (H215). */
export interface LeaseFloor {
  /** The floor in MB, or `null` when the signature has no measured run. */
  readonly floorMb: number | null;
  /** The reason of `--below-peak` when the stated memory is below the floor, else `null`. */
  readonly belowPeak: string | null;
}

/** The floor of a lease with no measured run of its signature. */
export const NO_FLOOR: LeaseFloor = Object.freeze({ floorMb: null, belowPeak: null });

/** One lease for `headroom report leases` (H78): its request, its end and its key, when it has one. */
export interface KeyedLease {
  readonly id: string;
  readonly holder: string;
  readonly job: string;
  readonly state: string;
  /** The memory of the request in MB, or `null` for a request with no memory. */
  readonly memoryMb: number | null;
  readonly peakMb: number | null;
  /** The lease limit in MB that stopped the run (H266), or `null`. */
  readonly limitStopMb?: number | null | undefined;
  readonly requestedAt: number;
  readonly grantedAt: number | null;
  readonly endedAt: number | null;
  readonly exitCode: number | null;
  /** This value is true when a signal stopped the run. */
  readonly stopped?: boolean | undefined;
  /** The last reason of the lease, for example why its wait ended. */
  readonly reason?: string | null | undefined;
  /** This value is true when the run has a log file. A detached run always has one. */
  readonly logged?: boolean | undefined;
  /** The key and the predictions, or `null` for a lease of an older client. */
  readonly keyed: LeaseKeyRow | null;
}

/** The column of the lease limit that stopped a run (H266), or 0. The release writes it in the usage. */
const LIMIT_STOP = "COALESCE(json_extract(l.usage, '$.limitStopMb'), 0)";

/** The columns of a past run for the memory prediction. */
const PAST_RUN = `l.peak_mb, ${LIMIT_STOP} AS stop_mb, l.ended_at - l.granted_at AS ran_ms, (COALESCE(l.exit_code, 0) <> 0 OR l.signal IS NOT NULL) AS failed`;

/** This function reads a row with the columns of `PAST_RUN`. */
function toPastRun(row: Record<string, unknown>): PastRun {
  return { peakMb: Number(row["peak_mb"]), stopMb: Number(row["stop_mb"]), ranMs: row["ran_ms"] === null ? null : Number(row["ran_ms"]), failed: Number(row["failed"]) === 1 };
}

/** This function reads a row with the columns of a run with a measured peak (H215). */
function toMeasuredRun(row: Record<string, unknown>): MeasuredRun {
  return { id: String(row["id"]), job: String(row["job"]), holder: String(row["holder"]), peakMb: Number(row["peak_mb"]), endedAt: Number(row["ended_at"]) };
}

/** This function reads a row of `lease_keys`, or gives `null` for a row with a kind that this version does not know. */
function toKeyRow(row: Record<string, unknown>): LeaseKeyRow | null {
  const kind = row["kind"];
  if (!isJobKind(kind)) return null;
  const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
  const number = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
  const warm = row["warm"];
  return {
    key: {
      kind,
      repo: text(row["repo"]),
      lock: text(row["lock"]),
      filter: text(row["filter"]),
      warm: warm === null || warm === undefined ? null : Number(warm) === 1,
      packages: number(row["packages"]),
      command: String(row["command"] ?? ""),
      ...(row["test_set"] === null || row["test_set"] === undefined ? {} : { testSet: String(row["test_set"]) }),
    },
    predictedMb: number(row["predicted_mb"]),
    rung: String(row["rung"]) as Rung,
    runs: Number(row["runs"] ?? 0),
    predictedMs: number(row["predicted_ms"]),
    runFrom: text(row["run_from"]) as RunSource | null,
    floorMb: number(row["floor_mb"]),
    belowPeak: text(row["below_peak"]),
  };
}

/**
 * This function reads the leases that a request started at or after `since`, the oldest first, with their keys (H78).
 * It only reads, so `headroom report leases` uses it on a database that it opens read-only. A database before step 4
 * of the schema has no keys.
 */
export function keyedLeases(db: DatabaseSync, since: number): KeyedLease[] {
  const hasKeys = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lease_keys'").get() !== undefined;
  const keys = hasKeys ? "k.*" : "NULL AS kind";
  const join = hasKeys ? "LEFT JOIN lease_keys k ON k.lease_id = l.id" : "";
  const rows = db
    .prepare(
      `SELECT l.id, l.holder, l.job, l.state, json_extract(l.amounts, '$.memory') AS memory_mb, l.peak_mb, ${LIMIT_STOP} AS limit_stop_mb, l.requested_at, l.granted_at,
         l.ended_at, l.exit_code, l.signal IS NOT NULL AS stopped, l.reason AS end_reason, l.log IS NOT NULL AS logged, ${keys} FROM leases l ${join} WHERE l.requested_at >= ? ORDER BY l.requested_at, l.id`,
    )
    .all(since);
  const number = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
  return rows.map((row) => ({
    id: String(row["id"]),
    holder: String(row["holder"]),
    job: String(row["job"]),
    state: String(row["state"]),
    memoryMb: number(row["memory_mb"]),
    peakMb: number(row["peak_mb"]),
    limitStopMb: number(row["limit_stop_mb"]) || null,
    requestedAt: Number(row["requested_at"]),
    grantedAt: number(row["granted_at"]),
    endedAt: number(row["ended_at"]),
    exitCode: number(row["exit_code"]),
    stopped: Number(row["stopped"]) === 1,
    reason: row["end_reason"] === null || row["end_reason"] === undefined ? null : String(row["end_reason"]),
    logged: Number(row["logged"]) === 1,
    keyed: row["kind"] === null || row["kind"] === undefined ? null : toKeyRow(row),
  }));
}

/**
 * This function reads the waits by cause of the leases that a request started at or after `since`, by the id of the lease.
 * It only reads. A database of an older version has no waits.
 */
export function leaseWaitCauses(db: DatabaseSync, since: number): Map<string, Partial<Record<WaitCause, number>>> {
  const waits = new Map<string, Partial<Record<WaitCause, number>>>();
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lease_waits'").get() === undefined) return waits;
  const rows = db.prepare("SELECT w.lease_id, w.cause, w.ms FROM lease_waits w JOIN leases l ON l.id = w.lease_id WHERE l.requested_at >= ?").all(since);
  for (const row of rows) {
    const cause = String(row["cause"]);
    if (!isWaitCause(cause)) continue;
    const id = String(row["lease_id"]);
    waits.set(id, { ...waits.get(id), [cause]: Number(row["ms"]) });
  }
  return waits;
}

/**
 * This function reads the refusals of the floor of a command at or after `since`, the oldest first (H218). It only reads.
 * A database of an older version has no such table, so it gives an empty list.
 */
export function floorRefusals(db: DatabaseSync, since: number): FloorRefusal[] {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'floor_refusals'").get() === undefined) return [];
  const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
  return db
    .prepare("SELECT * FROM floor_refusals WHERE at >= ? ORDER BY at, id")
    .all(since)
    .flatMap((row) => {
      const kind = String(row["kind"]);
      if (!isJobKind(kind)) return [];
      return [{
        at: Number(row["at"]),
        holder: String(row["holder"]),
        job: String(row["job"]),
        signature: { kind, repo: text(row["repo"]), filter: text(row["filter"]), warm: row["warm"] === null ? null : Number(row["warm"]) === 1, command: String(row["command"]) },
        statedMb: Number(row["stated_mb"]),
        floorMb: Number(row["floor_mb"]),
        peakMb: Number(row["peak_mb"]),
      }];
    });
}

/** The history of the leases and the memory that the replay of the grant policy reads (h296). */
export interface PoolHistory {
  readonly leases: readonly PoolLease[];
  readonly memory: readonly PoolMemorySample[];
}

/**
 * This function reads the history of the replay of the grant policy (h296), from `since` to `until`. The history has
 * the leases that ran with a memory amount, and the memory samples. It only reads. A lease inside another lease (h290) is not in it, because the
 * peak of its outer lease has its use. A database before step 4 of the schema has no keys, so each kind is `null`.
 */
export function poolHistory(db: DatabaseSync, since: number, until: number, options: PoolLeasesOptions = {}): PoolHistory {
  const memory = db
    .prepare("SELECT at, total_mb, available_mb FROM memory WHERE at >= ? AND at < ? ORDER BY at")
    .all(since, until)
    .map((row) => ({ at: Number(row["at"]), totalMb: Number(row["total_mb"]), availableMb: Number(row["available_mb"]) }));
  return { leases: withCurves(db, poolLeases(db, since, until, options)), memory };
}

/** This function adds the measured use to the leases of a history. A database before the table `lease_use` has no measure. */
function withCurves(db: DatabaseSync, leases: readonly PoolLease[]): PoolLease[] {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lease_use'").get() === undefined) return [...leases];
  const read = db.prepare("SELECT at, mb FROM lease_use WHERE lease_id = ? AND at >= ? AND at <= ? ORDER BY at");
  return leases.map((lease) => {
    const curve: UsePoint[] = read.all(lease.id, lease.grantedAt, lease.endedAt).map((row) => ({ afterMs: Number(row["at"]) - lease.grantedAt, mb: Number(row["mb"]) }));
    return curve.length === 0 ? lease : { ...lease, curve };
  });
}

/** The window and the filters of the rows of the use of the leases. */
export interface LeaseUseQuery {
  /** The time of the oldest row. */
  readonly since: number;
  readonly lease?: string | undefined;
  readonly holder?: string | undefined;
  /** The largest count of rows. With no limit, each row of the window is in the answer. */
  readonly limit?: number | undefined;
}

/** The options of `poolLeases`. */
export interface PoolLeasesOptions {
  /**
   * True: the leases have their predicted runs and their outer leases, and the list has the inner leases and the leases
   * that still run. A lease that still runs has the end `Infinity`. The default is false.
   */
  readonly queue?: boolean | undefined;
}

/**
 * This function reads the leases of a history of the grant policy (h296), the oldest request first. Each lease has no
 * parent and a memory amount. It was requested in the window, then granted and ended. With `queue`, the list is the
 * whole queue of the window (h318). The canary leases are not in the list, because they are not work.
 */
export function poolLeases(db: DatabaseSync, since: number, until: number, options: PoolLeasesOptions = {}): PoolLease[] {
  const queue = options.queue === true;
  const hasKeys = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lease_keys'").get() !== undefined;
  const kind = hasKeys ? "k.kind, k.predicted_ms" : "NULL AS kind, NULL AS predicted_ms";
  const join = hasKeys ? "LEFT JOIN lease_keys k ON k.lease_id = l.id" : "";
  const number = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
  return db
    .prepare(
      `SELECT l.id, l.job, json_extract(l.amounts, '$.memory') AS memory_mb, l.peak_mb, l.priority, l.loan_ms, l.requested_at, l.granted_at,
         l.ended_at, l.parent, ${kind} FROM leases l ${join}
       WHERE l.requested_at >= ? AND l.requested_at < ? AND l.granted_at IS NOT NULL ${queue ? "" : "AND l.ended_at IS NOT NULL AND l.parent IS NULL"}
         AND json_extract(l.amounts, '$.memory') > 0 AND l.holder <> ?
       ORDER BY l.requested_at, l.id`,
    )
    .all(since, until, CANARY_HOLDER)
    .map((row) => ({
      id: String(row["id"]),
      job: String(row["job"]),
      kind: row["kind"] === null || row["kind"] === undefined ? null : String(row["kind"]),
      amountMb: Number(row["memory_mb"]),
      peakMb: number(row["peak_mb"]),
      priority: Number(row["priority"] ?? 0),
      loanMs: number(row["loan_ms"]),
      requestedAt: Number(row["requested_at"]),
      grantedAt: Number(row["granted_at"]),
      endedAt: number(row["ended_at"]) ?? Number.POSITIVE_INFINITY,
      ...(queue ? { runMs: number(row["predicted_ms"]) } : {}),
      ...(queue && row["parent"] !== null ? { parent: String(row["parent"]) } : {}),
    }));
}

/** The tables of H183. Step 3 of the schema makes them. */
const REAP_SCHEMA = `
CREATE TABLE IF NOT EXISTS reap_shadow (
  pid INTEGER NOT NULL, created INTEGER NOT NULL, name TEXT NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
  above_since INTEGER NOT NULL, samples INTEGER NOT NULL, private_mb REAL NOT NULL, peak_mb REAL NOT NULL, owner TEXT NOT NULL,
  session TEXT, session_id TEXT, command TEXT, stdout TEXT NOT NULL, PRIMARY KEY (pid, created)
);
CREATE INDEX IF NOT EXISTS reap_shadow_last ON reap_shadow (last_at);
CREATE TABLE IF NOT EXISTS reap_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, pid INTEGER NOT NULL, created INTEGER NOT NULL, name TEXT NOT NULL,
  session TEXT, session_id TEXT, by_name TEXT, by_id TEXT, action TEXT NOT NULL, private_mb REAL NOT NULL, command TEXT,
  result TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reap_log_at ON reap_log (at);
`;

/** The table of the changes of the list of the safe stop (`safe-stop-list.ts`). The two lists are JSON texts. No prune removes a row. */
const SAFE_STOP_CHANGES_SCHEMA = `
CREATE TABLE IF NOT EXISTS safe_stop_changes (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, by TEXT, before TEXT NOT NULL, after TEXT NOT NULL, ask TEXT, ask_file TEXT, answered_by TEXT
);
`;

/** The table of the records of the safe stop (`safe-stop.ts`). Step 18 of the schema makes it. */
const SAFE_STOP_SCHEMA = `
CREATE TABLE IF NOT EXISTS safe_stops (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, image TEXT NOT NULL, pid INTEGER NOT NULL, created INTEGER NOT NULL,
  handles INTEGER NOT NULL, handles_per_second REAL, free_commit_mb REAL NOT NULL, commit_limit_mb REAL NOT NULL,
  outcome TEXT NOT NULL, reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS safe_stops_at ON safe_stops (at);
`;

/** The most rows that one read of the shadow log or of the reap log gives (H183). */
export const REAP_ROWS_MAX = 200;

/** One sleep of the computer (H30): its start and its end, in milliseconds since the epoch. The history has no samples in it. */
export type Sleep = readonly [from: number, to: number];

/** The settings of headroom. The store keeps them, and `headroom config` shows and changes them. */
export interface Config {
  /**
   * The temp root (H19), for example `D:\headroom\tmp`. Each job of `headroom run` gets the folder `<jobTemp>\<lease id>`
   * for its `TEMP`, `TMP` and `TMPDIR`. Without it, a job keeps the `TEMP` of its parent.
   */
  readonly jobTemp: string | null;
  /**
   * The URLs that the service monitor checks (H27), by name. Each one gives the instance `service:<name>`. Without the
   * setting, the list is empty and the monitor checks no URL.
   */
  readonly health: Readonly<Record<string, string>>;
  /** The things that expire, by name: an end date, or the `https` address of a server with a certificate. The default is none. */
  readonly expiry: ExpiryRecords;
  /**
   * The limit of a spawn-heavy job (H47): its peak process starts in one minute. A job above it does not run beside a
   * browser test. The default is 600.
   */
  readonly spawnHeavy: number;
  /**
   * The battery floor in percent (H31). On battery below it, a new heavy lease waits. The default is 25, and 0 turns the
   * rule off.
   */
  readonly batteryFloor: number;
  /** The usage file for the condition `usage<N` (H31). It has no default (H57): `null` with no setting, and `usage<N` then waits. */
  readonly usageFile: string | null;
  /**
   * The registry of the roles (H57). The folder `roles` next to this file holds the role files. It has no default: `null`
   * with no setting, and the roles are then unknown.
   */
  readonly rolesFile: string | null;
  /**
   * The rank file of the work items, which orders the waiting leases. It has no default: `null` with no setting, and the
   * queue then has no order by items.
   */
  readonly itemsFile: string | null;
  /**
   * The memory in MB that a lease does not take (H60). The default is 1024. A grant waits when it leaves less than this.
   * A computer with a low-memory line of its own sets the same number here, so that no grant crosses that line.
   */
  readonly memoryReserveMb: number;
  /**
   * The cores that the broker keeps out of the counted `cpu` pool for Mark (H23). The `cpu` amounts of the granted leases
   * do not take them. The default is 2, and 0 turns the reserve off.
   */
  readonly cpuReserve: number;
  /**
   * The presence rules (H33): true by default. While Mark works or is on a call, heavy jobs wait or run slower. False:
   * the daemon measures the presence, but the state changes no admission, no efficiency mode and no reserve.
   */
  readonly presence: boolean;
  /** The time with no input after which Mark is away, in ms (H33). The default is 5 minutes. */
  readonly awayAfterMs: number;
  /** The longest wait of a new heavy lease while Mark is busy, in ms (H33). The default is 20 minutes. */
  readonly busyWaitMs: number;
  /** The cores that the CPU reserve gets while Mark is present or busy (H33). The default is 2. */
  readonly presentReserve: number;
  /**
   * The level of the automatic drain, in MB of the non-paged pool and the paged pool together (H34). At or above it for
   * 2 minutes, new jobs wait for a reboot. The default is 6 GB, and 0 turns the rule off.
   */
  readonly autoDrainMb: number;
  /**
   * The automatic worktree cleanup (H175): false by default. False: the daemon writes only the plan of the cleanup. True: the
   * daemon also removes the trees of the plan, in batches.
   */
  readonly worktreeAutoClean: boolean;
  /**
   * The automatic reap (H183): false by default. In this version, true stops no process. A later version stops the processes
   * of the shadow log only after 7 days of shadow log with no wrong case.
   */
  readonly reapAuto: boolean;
  /**
   * The learned memory limit (H177): false by default. True: `--mem auto` also gives a hard memory limit to a job with a
   * measured run. The limit stops a job, so the owner of the computer turns it on.
   */
  readonly learnedLimit: boolean;
  /** The quiet hours in local time (H42), for example `22:00-07:00`. It has no default: `null` with no setting, and the condition `night` then waits. */
  readonly night: string | null;
  /** The cores that the leases get together in the quiet hours (H42), or `null` for no limit. */
  readonly nightCores: number | null;
  /** The file with the carbon intensity of the electric grid for `grid<N` (H43). It has no default: `null` with no setting, and `grid<N` then waits. */
  readonly gridFile: string | null;
  /** The budgets outside the computer (H10), with the account and the limit of each. It has no default: a budget that is not here is not read, and its condition waits. */
  readonly outsideBudgets: OutsideBudgetSettings;
  /** The rating of each drive from its maker (H37), by mount point. `disk.speed` gives the write life of a drive with a rating. */
  readonly driveRatings: DriveRatings;
  /**
   * The images that the safe stop can stop (`safe-stop.ts`). The default has only `SystemSettings.exe`, and an empty list
   * turns the safe stop off. A new image is a decision of the owner of the computer.
   */
  readonly safeStopImages: readonly string[];
  /** The dry run of the safe stop: false by default. True: the safe stop writes its records and stops no process. */
  readonly safeStopDryRun: boolean;
  /**
   * The folder of the asks (`safe-stop-list.ts`): one file `<id>.json` for each question to the owner of the computer. It has
   * no default. Without it, the safe stop gets no new program.
   */
  readonly asksFolder: string | null;
  /**
   * The holders that are persons (`person.ts`). A request of a person goes to the front of the queue. `null` is the
   * default: the user of the daemon. An empty list turns the person class off.
   */
  readonly personHolders: readonly string[] | null;
  /**
   * The owner kinds of the start trace (H188). The daemon puts their processes in job objects, and also the processes of
   * the granted leases. Then it names each start in their trees. The default is `session`, `mcp`, `service` and `docker`. An
   * empty list turns the trace off.
   */
  readonly startTrace: readonly OwnerKind[];
  /**
   * The owner kinds whose jobs of the trace refuse a breakaway (H191). Thus the children of their processes stay in the
   * trace. The default is `session`. With an empty list, each job lets a child break away, as before H191.
   */
  readonly startTraceHold: readonly OwnerKind[];
  /**
   * The cap on the process starts of the computer at the grant of a lease (H197): steps by the time since the boot. The
   * default is `START_CAP_DEFAULT`, and an empty list turns the cap off.
   */
  readonly startCap: StartCap;
  /**
   * The grant policy of the memory (h296). The default is the rule of the holds. The pooled policy counts each granted
   * lease at its peak so far, with one margin for the growth of all of them.
   */
  readonly grantPolicy: GrantPolicy;
  /** The engine that picks the next lease of the queue: `broker` or `scheduler`. The platform gives the default. */
  readonly queueEngine: QueueEngine;
  /** The rule of a later request with a known run, when the start of the first request is a guess: `hold` (the default) or `pass`. */
  readonly guessedStart: GuessedStartRule;
  /** The rule that gives the expected start rate of a lease for the start cap: `peak` (the default) or `window`. */
  readonly startRateRule: StartRateRule;
  /**
   * The alert limits that differ from the defaults (H179), by the names of `AlertRules`. A computer with its own lines (for
   * example a hold of the jobs below 2 GB of available memory) sets them here. The default is no differences.
   */
  readonly alerts: Readonly<Partial<AlertRules>>;
}

/** The lowest level of the automatic drain that is not 0: 1 GB. The highest level: 1 TB. */
export const AUTO_DRAIN_MIN_MB = 1024;
export const AUTO_DRAIN_MAX_MB = 1_048_576;

/** This function tells if a level of the automatic drain is valid: 0 (off), or a whole number of MB from 1 GB to 1 TB. */
export function isAutoDrainLevel(mb: number): boolean {
  return mb === 0 || (Number.isInteger(mb) && mb >= AUTO_DRAIN_MIN_MB && mb <= AUTO_DRAIN_MAX_MB);
}

/** The longest time of the settings `awayAfterMs` and `busyWaitMs`: one day. */
export const PRESENCE_TIME_MAX_MS = 86_400_000;
/** The shortest time of the setting `awayAfterMs`: 30 seconds. */
export const AWAY_AFTER_MIN_MS = 30_000;

/** This function reads a setting in ms. A value that is not a whole number from `min` to one day gives the default. */
function msOf(value: string | undefined, min: number, fallback: number): number {
  const ms = Number(value);
  return value !== undefined && Number.isInteger(ms) && ms >= min && ms <= PRESENCE_TIME_MAX_MS ? ms : fallback;
}

/** This function reads the setting `night` (H42). A text that is not two local times gives no hours. */
function nightOf(value: string | undefined): string | null {
  return value === undefined || parseNight(value) === null ? null : value;
}

/** This function reads the setting `nightCores` (H42). A value that is not above 0 gives no limit. */
function nightCoresOf(value: string | undefined): number | null {
  const cores = Number(value);
  return value !== undefined && Number.isFinite(cores) && cores > 0 ? cores : null;
}

/** This function reads the setting `cpuReserve` or `presentReserve`. A negative value or a value that is not a number gives the default. */
function cpuReserveOf(value: string | undefined, fallback: number = CPU_RESERVE_DEFAULT): number {
  const reserve = Number(value);
  return value !== undefined && Number.isFinite(reserve) && reserve >= 0 ? reserve : fallback;
}

/** The memory in MB that a lease does not take, by default (H60). `headroom config memory-reserve` changes it. */
export const MEMORY_RESERVE_DEFAULT_MB = 1024;

/** This function reads the setting `memoryReserveMb`. A value that is not a whole number of 0 or more gives the default. */
function memoryReserveOf(value: string | undefined): number {
  const reserve = Number(value);
  return value !== undefined && value !== "" && Number.isInteger(reserve) && reserve >= 0 ? reserve : MEMORY_RESERVE_DEFAULT_MB;
}

/** This function reads the setting `batteryFloor`. A value that is not a whole number from 0 to 100 gives the default. */
function batteryFloorOf(value: string | undefined): number {
  const floor = Number(value);
  return value !== undefined && Number.isInteger(floor) && floor >= 0 && floor <= 100 ? floor : BATTERY_FLOOR_DEFAULT;
}

/** This function reads the setting `autoDrainMb`. A value that is not a valid level gives the default. */
function autoDrainOf(value: string | undefined): number {
  const mb = Number(value);
  return value !== undefined && value !== "" && isAutoDrainLevel(mb) ? mb : AUTO_DRAIN_DEFAULT_MB;
}

/** This function reads the setting `spawnHeavy`. A value that is not a number above 0 gives the default. */
function spawnLimitOf(value: string | undefined): number {
  const limit = Number(value);
  return value !== undefined && Number.isFinite(limit) && limit > 0 ? limit : SPAWN_HEAVY_DEFAULT;
}

/** This function reads the setting `health`. A value that is not an object of strings gives the empty default list. */
function healthOf(value: string | undefined): Readonly<Record<string, string>> {
  if (value === undefined) return DEFAULT_HEALTH;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return DEFAULT_HEALTH;
    const entries = Object.entries(parsed);
    return entries.every(([, url]) => typeof url === "string") ? (Object.fromEntries(entries) as Record<string, string>) : DEFAULT_HEALTH;
  } catch {
    return DEFAULT_HEALTH;
  }
}

/** One stored measurement of a resource instance, in the unit of its kind. */
export interface ResourceRow extends Measurement {
  readonly at: number;
}

/**
 * The time that the store keeps each snapshot of the pool tags: 48 hours. A slope of a tag over a window of some hours
 * needs each snapshot of the window, and of a window before it to compare. With a shorter time, the result of a fit
 * changed with the time of the read.
 */
const POOL_TAGS_KEEP_MS = 48 * 3_600_000;
/** The time that the store keeps one snapshot of the pool tags for each hour (H53). A slow leak shows over days. */
const POOL_TAGS_HOURLY_KEEP_MS = 7 * 24 * 3_600_000;

/** One stored snapshot of the pool tags: the non-paged and the paged pool of each tag, in MB. */
export interface PoolTagSnapshot {
  readonly at: number;
  readonly tags: ReadonlyMap<string, number>;
  readonly paged: ReadonlyMap<string, number>;
}

/** The end of a window of the readers of the history with no end. */
const NO_END = Number.MAX_SAFE_INTEGER;

/** The cost of the synced writes of the store since its open (H204). */
export interface StoreSyncs {
  /** The count of synced writes. */
  readonly writes: number;
  /** The time of all the synced writes, in ms. */
  readonly totalMs: number;
  /** The longest synced write, in ms. */
  readonly slowestMs: number;
}

/**
 * The name of the store in its SQLite spans: the attribute `db.namespace`. It is a name and not a path, because a path can
 * hold a user name.
 */
export const STORE_NAMESPACE = "store";

/**
 * The store. The file uses `synchronous` NORMAL, so a crash of the system loses the writes after the last sync (H204).
 * Thus each change of the state of a lease and the key of a new lease are synced writes. A synced write is on the disk
 * when the call returns. A heartbeat, a peak or a reason of a lease changes no state, and it gets the low cost of
 * NORMAL. The sync of a write also keeps each earlier write of the file.
 *
 * The store prepares each statement at each call. It keeps no statement from its open. Thus the daemon can open the
 * store before the OpenTelemetry SDK starts: each statement in a span after that start gets its span. From
 * `@mark1russell7/sqlite` 0.9.0, a statement that is prepared before the SDK starts gets no span at any time (H306).
 */
export class Store {
  readonly #db: DatabaseSync;
  readonly #path: string;
  /** The state of each active lease at its last synced write. A lease that ended has no entry. */
  readonly #syncedStates = new Map<string, LeaseState>();
  #syncWrites = 0;
  #syncMs = 0;
  #slowestSyncMs = 0;

  constructor(path: string) {
    this.#path = path;
    this.#db = openDatabase(path, { synchronous: "NORMAL", busyTimeoutMs: 5000, makeFolder: true, trace: sqliteTrace({ namespace: STORE_NAMESPACE }) });
    // A step of the migration can fail. Then the store closes the file, so the file is not held open.
    try {
      migrate(this.#db, MIGRATIONS, { name: "headroom" });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  /**
   * This function writes a lease, new or changed. A new lease and a change of its state are on the disk when the
   * function returns (H204). A different change gets the low cost of NORMAL.
   */
  saveLease(lease: Lease): void {
    const changed = this.#syncedStates.get(lease.id) !== lease.state;
    const write = (): void => {
      this.#writeLease(lease);
    };
    if (!changed) {
      write();
      return;
    }
    this.#synced(write);
    if (isActive(lease)) this.#syncedStates.set(lease.id, lease.state);
    else this.#syncedStates.delete(lease.id);
  }

  /** This function gives the cost of the synced writes since the open of the store (H204). */
  syncs(): StoreSyncs {
    return { writes: this.#syncWrites, totalMs: Math.round(this.#syncMs * 10) / 10, slowestMs: Math.round(this.#slowestSyncMs * 10) / 10 };
  }

  /** This function does a write in a synced transaction, and adds its time to the cost (H204). */
  #synced(write: () => void): void {
    const begin = performance.now();
    syncedTransaction(this.#db, write);
    const ms = performance.now() - begin;
    this.#syncWrites++;
    this.#syncMs += ms;
    this.#slowestSyncMs = Math.max(this.#slowestSyncMs, ms);
  }

  /** This function writes the row of a lease, with no transaction of its own. */
  #writeLease(lease: Lease): void {
    this.#db
      .prepare(
        `INSERT INTO leases (id, holder, job, amounts, priority, pid, ttl_ms, state, requested_at, granted_at, ended_at, heartbeat_at, reason, peak_mb, usage,
           exit_code, signal, log, processes, peak_starts_per_min, spawn, conditions, conditions_met_at, unmet, cpu_cap, peak_cores, peak_gpu_mb, cancelled_by, folder,
           loan_ms, loan, start_budget, parent, claim, detached, number_epoch, number_seq, item, waited_ms, gave_back, kind, place_at, requeue, programs, chain_mb, disk_cap)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET priority = excluded.priority, pid = excluded.pid, state = excluded.state, granted_at = excluded.granted_at,
           ended_at = excluded.ended_at, heartbeat_at = excluded.heartbeat_at, reason = excluded.reason, peak_mb = excluded.peak_mb,
           usage = excluded.usage, exit_code = excluded.exit_code, signal = excluded.signal, log = excluded.log, processes = excluded.processes,
           peak_starts_per_min = excluded.peak_starts_per_min, spawn = excluded.spawn, conditions_met_at = excluded.conditions_met_at,
           unmet = excluded.unmet, peak_cores = excluded.peak_cores, peak_gpu_mb = excluded.peak_gpu_mb, cancelled_by = excluded.cancelled_by,
           loan = excluded.loan, number_epoch = excluded.number_epoch, number_seq = excluded.number_seq, gave_back = excluded.gave_back,
           programs = excluded.programs, chain_mb = excluded.chain_mb, disk_cap = excluded.disk_cap`,
      )
      .run(
        lease.id, lease.holder, lease.job, JSON.stringify(lease.amounts), lease.priority, lease.pid, lease.ttlMs,
        lease.state, lease.requestedAt, lease.grantedAt, lease.endedAt, lease.heartbeatAt, lease.reason, lease.peakMb,
        lease.usage === undefined ? null : JSON.stringify(lease.usage),
        lease.exitCode ?? null, lease.signal ?? null, lease.log ?? null, lease.processes ?? null,
        lease.peakStartsPerMin ?? null, lease.spawn === undefined ? null : JSON.stringify(lease.spawn),
        lease.conditions === undefined ? null : JSON.stringify(lease.conditions), lease.conditionsMetAt ?? null,
        lease.unmet === undefined ? null : JSON.stringify(lease.unmet), lease.cpuCap ?? null, lease.peakCores ?? null, lease.peakGpuMb ?? null,
        lease.cancelledBy ?? null, lease.folder ?? null,
        lease.loanMs ?? null, lease.loan === undefined ? null : JSON.stringify(lease.loan), lease.startBudget ?? null,
        lease.parent ?? null, lease.claim ?? null, lease.detached === true ? 1 : null,
        lease.number?.epoch ?? null, lease.number?.seq ?? null, lease.item ?? null,
        lease.waitedMs ?? null, lease.gaveBack === undefined ? null : JSON.stringify(lease.gaveBack), lease.kind ?? null,
        lease.placeAt ?? null, lease.requeue ?? null,
        lease.programs === undefined ? null : JSON.stringify(lease.programs),
        lease.chainMb === undefined ? null : JSON.stringify(lease.chainMb),
        lease.diskCap === undefined ? null : JSON.stringify(lease.diskCap),
      );
  }

  /**
   * This function writes the changes of the measured peaks of the granted leases (h289). It removes the rows of the
   * dropped leases first, then writes the new and the grown records.
   */
  saveLeasePeaks(changes: PeakChanges, now: number = Date.now()): void {
    const growths = changes.growths ?? [];
    const kindPeaks = changes.kindPeaks ?? [];
    if (changes.saved.length === 0 && changes.dropped.length === 0 && growths.length === 0 && kindPeaks.length === 0) return;
    transaction(this.#db, () => {
      const drop = this.#db.prepare("DELETE FROM lease_peaks WHERE lease_id = ?");
      for (const id of changes.dropped) drop.run(id);
      const save = this.#db.prepare(
        `INSERT INTO lease_peaks (lease_id, resource, peak, since, slots, growth) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (lease_id, resource) DO UPDATE SET peak = excluded.peak, since = excluded.since, slots = excluded.slots, growth = excluded.growth`,
      );
      for (const record of changes.saved) save.run(record.leaseId, record.id, record.peak, record.since, JSON.stringify(record.slots), record.growth ?? null);
      // h308: the growth of each long lease at its end. The margin of the long holds reads the last of them.
      const grew = this.#db.prepare("INSERT OR REPLACE INTO hold_growths (lease_id, resource, growth, ended_at) VALUES (?, ?, ?, ?)");
      for (const growth of growths) grew.run(growth.leaseId, growth.id, growth.growth, now);
      // The own peak of each ended lease of a known kind. Only the last `KIND_PEAKS_KEPT` of each kind and id stay.
      const kept = this.#db.prepare("INSERT OR REPLACE INTO kind_peaks (lease_id, resource, kind, peak, run_ms, ended_at) VALUES (?, ?, ?, ?, ?, ?)");
      const prune = this.#db.prepare(
        `DELETE FROM kind_peaks WHERE kind = ? AND resource = ? AND lease_id NOT IN
           (SELECT lease_id FROM kind_peaks WHERE kind = ? AND resource = ? ORDER BY ended_at DESC, lease_id DESC LIMIT ?)`,
      );
      for (const peak of kindPeaks) kept.run(peak.leaseId, peak.id, peak.kind, peak.peak, Math.round(peak.runMs), now);
      for (const kind of new Set(kindPeaks.map((peak) => JSON.stringify([peak.kind, peak.id])))) {
        const [name, id] = JSON.parse(kind) as [string, string];
        prune.run(name, id, name, id, KIND_PEAKS_KEPT);
      }
    });
  }

  /** This function reads the own peaks of the ended leases of a kind for an id, the oldest first. */
  kindPeaks(kind: string, id: string, limit: number = KIND_PEAKS_KEPT): number[] {
    return this.#db
      .prepare("SELECT peak FROM kind_peaks WHERE kind = ? AND resource = ? ORDER BY ended_at DESC, lease_id DESC LIMIT ?")
      .all(kind, id, limit)
      .map((row) => Number(row["peak"]))
      .reverse();
  }

  /** This function reads the growths of the long leases of an id at their ends, the newest first (h308). */
  holdGrowths(id: string, limit: number = HOLD_GROWTHS_KEPT): number[] {
    return this.#db
      .prepare("SELECT growth FROM hold_growths WHERE resource = ? ORDER BY ended_at DESC LIMIT ?")
      .all(id, limit)
      .map((row) => Number(row["growth"]));
  }

  /** This function writes the changed waits of the leases by cause. */
  saveLeaseWaits(waits: readonly LeaseWait[]): void {
    if (waits.length === 0) return;
    transaction(this.#db, () => {
      const save = this.#db.prepare("INSERT OR REPLACE INTO lease_waits (lease_id, cause, ms, since) VALUES (?, ?, ?, ?)");
      for (const wait of waits) save.run(wait.leaseId, wait.cause, Math.round(wait.ms), wait.since);
    });
  }

  /** This function reads the waits by cause of the leases that wait. */
  leaseWaits(): LeaseWait[] {
    return this.#db
      .prepare("SELECT w.lease_id, w.cause, w.ms, w.since FROM lease_waits w JOIN leases l ON l.id = w.lease_id WHERE l.state = 'waiting' ORDER BY w.lease_id, w.cause")
      .all()
      .flatMap((row) => {
        const cause = String(row["cause"]);
        return isWaitCause(cause) ? [{ leaseId: String(row["lease_id"]), cause, ms: Number(row["ms"]), since: row["since"] === null ? null : Number(row["since"]) }] : [];
      });
  }

  /** This function reads the measured peaks of the granted leases (h289). */
  leasePeaks(): LeasePeak[] {
    return this.#db
      .prepare("SELECT p.lease_id, p.resource, p.peak, p.since, p.slots, p.growth FROM lease_peaks p JOIN leases l ON l.id = p.lease_id WHERE l.state = 'granted' ORDER BY p.lease_id, p.resource")
      .all()
      .map((row) => ({
        leaseId: String(row["lease_id"]), id: String(row["resource"]), peak: Number(row["peak"]), since: Number(row["since"]),
        slots: slotsOf(row["slots"]),
        ...(row["growth"] === null || row["growth"] === undefined ? {} : { growth: Number(row["growth"]) }),
      }));
  }

  /** This function reads the leases whose id starts with a prefix, the newest first. A full id gives at most one lease. */
  leasesByPrefix(prefix: string, limit = 10): Lease[] {
    return this.#db
      .prepare("SELECT * FROM leases WHERE substr(id, 1, ?) = ? ORDER BY requested_at DESC LIMIT ?")
      .all(prefix.length, prefix, limit)
      .map(toLease);
  }

  /**
   * This function reads the leases of a job, the newest request first. With a holder, only the leases of that holder.
   * With a time, only the leases that were active at that time or after it.
   */
  leasesOfJob(job: string, options: { readonly holder?: string | undefined; readonly since?: number | undefined; readonly limit?: number | undefined } = {}): Lease[] {
    const since = options.since ?? 0;
    const holder = options.holder ?? null;
    return this.#db
      .prepare(
        `SELECT * FROM leases WHERE job = ? AND (? IS NULL OR holder = ?) AND (ended_at IS NULL OR ended_at >= ? OR requested_at >= ?)
         ORDER BY requested_at DESC LIMIT ?`,
      )
      .all(job, holder, holder, since, since, options.limit ?? 100)
      .map(toLease);
  }

  /** This function reads the ended leases of the grant policy that were requested in a window (h296), from `poolLeases`. */
  poolLeases(since: number, until: number): PoolLease[] {
    return poolLeases(this.#db, since, until);
  }

  /** This function reads the active leases: the waiting and the granted ones. */
  activeLeases(): Lease[] {
    return this.#db.prepare("SELECT * FROM leases WHERE state IN ('waiting', 'granted')").all().map(toLease);
  }

  /** This function reads one lease, or gives `null` when the store does not have it. */
  lease(id: string): Lease | null {
    const row = this.#db.prepare("SELECT * FROM leases WHERE id = ?").get(id);
    return row === undefined ? null : toLease(row);
  }

  /**
   * This function makes the epoch of the broker go up, and gives the new epoch. The daemon calls it one time at each
   * start. The write is on the disk when the function returns, so a crash does not give the same epoch two times.
   */
  nextEpoch(): number {
    let epoch = 0;
    this.#synced(() => {
      const row = this.#db.prepare("INSERT INTO grant_epoch (id, epoch) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET epoch = epoch + 1 RETURNING epoch").get();
      epoch = Number(row?.["epoch"]);
    });
    return epoch;
  }

  /**
   * This function gives the id of this store (H332). The engine calls it one time at each start. A new store gets a new id.
   * A restored copy is a different file, so it gets a new id too: its epoch is old, and the boxes saw larger ones.
   *
   * A restored box does not know its last orders. So the same write clears the attach name of its room, and the engine
   * attaches again. A restore of the whole disk keeps the identity of the file, so this function does not find it.
   */
  identity(newId: () => string = randomUUID): StoreIdentity {
    const file = fileIdentity(this.#path);
    const row = this.#db.prepare("SELECT store, file FROM grant_store WHERE id = 1").get();
    if (row !== undefined && String(row["file"]) === file) return { id: String(row["store"]), start: "kept" };
    const store = newId();
    this.#synced(() => {
      this.#db.prepare("INSERT INTO grant_store VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET store = excluded.store, file = excluded.file").run(store, file);
      const room = row === undefined ? null : this.room();
      if (room !== null) this.#writeRooms("own", { ...room, attach: "" });
    });
    return { id: store, start: row === undefined ? "new" : "restored" };
  }

  /** This function gives the epoch of the last start of the broker, or 0 before the first start. */
  epoch(): number {
    const row = this.#db.prepare("SELECT epoch FROM grant_epoch WHERE id = 1").get();
    return row === undefined ? 0 : Number(row["epoch"]);
  }

  /**
   * This function writes the last applied number of a source of the box, with the replaced stores of the source. The write
   * is on the disk when the function returns. Thus the box refuses an older number also after a crash.
   */
  saveGrantGate(entry: GrantGateEntry): void {
    const { source, number, pastStores } = entry;
    this.#synced(() => {
      this.#db
        .prepare(
          `INSERT INTO grant_gate (source, epoch, seq, store, past_stores) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (source) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq, store = excluded.store, past_stores = excluded.past_stores`,
        )
        .run(source, number.epoch, number.seq, number.store ?? null, pastStores.length === 0 ? null : JSON.stringify(pastStores));
    });
  }

  /** This function reads the last applied number and the replaced stores of each source of the box. */
  grantGate(): GrantGateEntry[] {
    return this.#db
      .prepare("SELECT source, epoch, seq, store, past_stores FROM grant_gate ORDER BY source")
      .all()
      .map((row) => ({
        source: String(row["source"]),
        number: { epoch: Number(row["epoch"]), seq: Number(row["seq"]), ...(row["store"] === null ? {} : { store: String(row["store"]) }) },
        pastStores: row["past_stores"] === null ? [] : (JSON.parse(String(row["past_stores"])) as string[]),
      }));
  }

  /**
   * This function writes the room of this broker from its parent, or removes it with `null` (H333). The write is on the disk
   * when the function returns, so a crash cannot lose a state that the parent heard.
   */
  saveRoom(state: RoomState | null): void {
    this.#saveRooms("own", state);
  }

  /** This function reads the room of this broker from its parent (H333), or gives `null` for a broker with no parent. */
  room(): RoomState | null {
    return this.#rooms("own") as RoomState | null;
  }

  /** This function writes the shares of the boxes of this broker (H333). The write is on the disk when the function returns. */
  saveRoomShares(state: RoomSharesState): void {
    this.#saveRooms("shares", state);
  }

  /** This function reads the shares of the boxes of this broker (H333), or gives `null` when it has no box. */
  roomShares(): RoomSharesState | null {
    return this.#rooms("shares") as RoomSharesState | null;
  }

  #saveRooms(name: string, state: unknown): void {
    this.#synced(() => {
      if (state === null) this.#db.prepare("DELETE FROM rooms WHERE name = ?").run(name);
      else this.#writeRooms(name, state);
    });
  }

  /** This function writes one row of the rooms, in the transaction of its caller. */
  #writeRooms(name: string, state: unknown): void {
    this.#db.prepare("INSERT INTO rooms VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET state = excluded.state").run(name, JSON.stringify(state));
  }

  #rooms(name: string): unknown {
    const row = this.#db.prepare("SELECT state FROM rooms WHERE name = ?").get(name);
    return row === undefined ? null : JSON.parse(String(row["state"]));
  }

  /** This function reads the settings. A setting that the store does not have is `null`. */
  config(): Config {
    const values = new Map<string, string>();
    for (const row of this.#db.prepare("SELECT name, value FROM settings").all()) values.set(String(row["name"]), String(row["value"]));
    return {
      jobTemp: values.get("jobTemp") ?? null,
      health: healthOf(values.get("health")),
      expiry: expiryRecordsOf(values.get("expiry")),
      spawnHeavy: spawnLimitOf(values.get("spawnHeavy")),
      batteryFloor: batteryFloorOf(values.get("batteryFloor")),
      usageFile: values.get("usageFile") ?? null,
      rolesFile: values.get("rolesFile") ?? null,
      itemsFile: values.get("itemsFile") ?? null,
      memoryReserveMb: memoryReserveOf(values.get("memoryReserveMb")),
      cpuReserve: cpuReserveOf(values.get("cpuReserve")),
      presence: values.get("presence") !== "off",
      awayAfterMs: msOf(values.get("awayAfterMs"), AWAY_AFTER_MIN_MS, AWAY_AFTER_DEFAULT_MS),
      busyWaitMs: msOf(values.get("busyWaitMs"), 0, BUSY_WAIT_DEFAULT_MS),
      presentReserve: cpuReserveOf(values.get("presentReserve"), PRESENT_RESERVE_DEFAULT),
      autoDrainMb: autoDrainOf(values.get("autoDrainMb")),
      worktreeAutoClean: values.get("worktreeAutoClean") === "on",
      reapAuto: values.get("reapAuto") === "on",
      learnedLimit: values.get("learnedLimit") === "on",
      night: nightOf(values.get("night")),
      nightCores: nightCoresOf(values.get("nightCores")),
      gridFile: values.get("gridFile") ?? null,
      outsideBudgets: outsideBudgetsOf(values.get("outsideBudgets")),
      driveRatings: driveRatingsOf(values.get("driveRatings")),
      safeStopImages: safeStopImagesOf(values.get("safeStopImages")),
      safeStopDryRun: values.get("safeStopDryRun") === "on",
      asksFolder: values.get("asksFolder") ?? null,
      personHolders: personHoldersOf(values.get("personHolders")),
      startTrace: traceKindsOf(values.get("startTrace")),
      startTraceHold: traceKindsOf(values.get("startTraceHold"), TRACE_HOLD_KINDS),
      startCap: startCapOf(values.get("startCap")),
      grantPolicy: grantPolicyOf(values.get("grantPolicy")),
      queueEngine: queueEngineOf(values.get("queueEngine")),
      guessedStart: guessedStartOf(values.get("guessedStart")),
      startRateRule: startRateRuleOf(values.get("startRateRule")),
      alerts: alertRulesOf(values.get("alerts")),
    };
  }

  /**
   * This function sets one setting. `null` removes it. The value of `health`, `expiry`, `alerts`, `startCap`,
   * `safeStopImages`, `personHolders`, `outsideBudgets`, `driveRatings` and `grantPolicy` is its JSON text. The value of `presence`, `worktreeAutoClean`, `reapAuto`, `learnedLimit` and `safeStopDryRun` is `on` or `off`. The value of `queueEngine`, `guessedStart` and `startRateRule` is its name. The value of `startTrace` and `startTraceHold` is `off` or owner kinds with
   * commas. The values of the other settings are numbers as text.
   */
  setConfig(name: keyof Config, value: string | null): void {
    if (value === null) this.#db.prepare("DELETE FROM settings WHERE name = ?").run(name);
    else this.#db.prepare("INSERT INTO settings VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value").run(name, value);
  }

  /**
   * This function sets the rule of the expected start rate, and `null` gives the default. A change of the rule in force also
   * writes its time, because the waits before it come from the other rule.
   */
  setStartRateRule(rule: StartRateRule | null, now: number): void {
    const before = this.config().startRateRule;
    this.setConfig("startRateRule", rule);
    if (this.config().startRateRule !== before) this.#db.prepare("INSERT INTO settings VALUES ('startRateRuleAt', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value").run(String(now));
  }

  /** This function reads the planned drain from the settings (H34), or gives `null` without a drain. */
  drain(): Drain | null {
    const row = this.#db.prepare("SELECT value FROM settings WHERE name = 'drain'").get();
    return row === undefined ? null : parseDrain(String(row["value"]));
  }

  /**
   * This function reads the hold of the automatic drain (H34): the time of the last `headroom drain --cancel`. Until the
   * pools fall under the end level, or until a reboot, the rule starts no drain. It gives `null` without a hold.
   */
  autoDrainHold(): number | null {
    const row = this.#db.prepare("SELECT value FROM settings WHERE name = 'autoDrainHold'").get();
    const at = row === undefined ? Number.NaN : Number(row["value"]);
    return Number.isFinite(at) ? at : null;
  }

  /** This function writes the hold of the automatic drain (H34), so it continues after a restart of the daemon. `null` removes it. */
  setAutoDrainHold(at: number | null): void {
    if (at === null) this.#db.prepare("DELETE FROM settings WHERE name = 'autoDrainHold'").run();
    else this.#db.prepare("INSERT INTO settings VALUES ('autoDrainHold', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value").run(String(at));
  }

  /** This function reads the written bytes of the drives by day (H37), as the text of `DriveSpeeds.writes`. */
  driveWrites(): string | null {
    const row = this.#db.prepare("SELECT value FROM settings WHERE name = 'driveWrites'").get();
    return row === undefined ? null : String(row["value"]);
  }

  /** This function writes the written bytes of the drives by day (H37), so a restart of the daemon keeps them. */
  setDriveWrites(text: string): void {
    this.#db.prepare("INSERT INTO settings VALUES ('driveWrites', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value").run(text);
  }

  /** This function writes the planned drain to the settings (H34), so it continues after a restart of the daemon. `null` removes it. */
  setDrain(drain: Drain | null): void {
    if (drain === null) this.#db.prepare("DELETE FROM settings WHERE name = 'drain'").run();
    else this.#db.prepare("INSERT INTO settings VALUES ('drain', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value").run(JSON.stringify(drain));
  }

  /** This function reads the holder of the newest lease of each folder where a job ran (H72). */
  folderHolders(): FolderHolder[] {
    // SQLite takes the holder from the row with the newest request.
    return this.#db
      .prepare("SELECT folder, holder, MAX(requested_at) AS at FROM leases WHERE folder IS NOT NULL GROUP BY folder ORDER BY folder")
      .all()
      .map((row) => ({ folder: String(row["folder"]), holder: String(row["holder"]), at: Number(row["at"]) }));
  }

  /** This function reads the leases that ended from a time to an end time, the newest first. By default, no end. */
  endedLeases(since: number, limit = 100, until: number = NO_END): Lease[] {
    return this.#db.prepare("SELECT * FROM leases WHERE ended_at >= ? AND ended_at < ? ORDER BY ended_at DESC LIMIT ?").all(since, until, limit).map(toLease);
  }

  /**
   * This function reads the last runs of a job with a measured peak, the newest first. With a holder, only the runs of that
   * holder. With a repo (H78), it leaves out the runs with a key of another repo. A run with no key stays.
   */
  jobRuns(job: string, holder?: string, limit: number = PEAK_RUNS, repo: string | null = null): PastRun[] {
    return this.#rowsOfJob(PAST_RUN, "l.peak_mb IS NOT NULL", job, holder, limit, repo).map(toPastRun);
  }

  /**
   * This function reads the process starts of the last runs of a job that ended, the newest first (H233). With a holder,
   * only the runs of that holder. With a repo, it leaves out the runs with a key of another repo. With a test set, it reads
   * only the runs of that set of tests.
   */
  startTotalsOf(job: string, holder?: string, limit: number = PEAK_RUNS, repo: string | null = null, testSet: string | null = null): number[] {
    return this.#ofJob("l.processes", COUNTED_STARTS, job, holder, limit, repo, testSet);
  }

  /** This function reads one column of the last runs of a job, the newest first, for `startTotalsOf` and `runTimesOf`. */
  #ofJob(column: string, ran: string, job: string, holder: string | undefined, limit: number, repo: string | null, testSet: string | null = null): number[] {
    return this.#rowsOfJob(`${column} AS value`, ran, job, holder, limit, repo, testSet).map((row) => Number(row["value"]));
  }

  /** This function reads columns of the last runs of a job, the newest first. */
  #rowsOfJob(columns: string, ran: string, job: string, holder: string | undefined, limit: number, repo: string | null, testSet: string | null = null): Record<string, unknown>[] {
    const join = repo === null && testSet === null ? "" : "LEFT JOIN lease_keys k ON k.lease_id = l.id";
    const where = [
      `l.job = ?`, ran, ...(holder === undefined ? [] : ["l.holder = ?"]), ...(repo === null ? [] : ["(k.repo IS NULL OR k.repo = ?)"]),
      ...(testSet === null ? [] : ["k.test_set = ?"]),
    ];
    const values = [job, ...(holder === undefined ? [] : [holder]), ...(repo === null ? [] : [repo]), ...(testSet === null ? [] : [testSet]), limit];
    return this.#db.prepare(`SELECT ${columns} FROM leases l ${join} WHERE ${where.join(" AND ")} ORDER BY l.ended_at DESC LIMIT ?`).all(...values);
  }

  /**
   * This function writes the key of a lease and the predictions at its request (H78). The key is on the disk when the
   * function returns (H204). `floor` is the floor of its signature at the request, and `belowPeak` is the reason of a
   * lease below that floor (H215).
   */
  saveLeaseKey(id: string, key: JobKey, memory: MemoryPrediction, run: RunEstimate, floor: LeaseFloor = NO_FLOOR): void {
    this.#synced(() => this.#writeLeaseKey(id, key, memory, run, floor));
  }

  /** This function writes the row of the key of a lease, with no transaction of its own. */
  #writeLeaseKey(id: string, key: JobKey, memory: MemoryPrediction, run: RunEstimate, floor: LeaseFloor): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO lease_keys (lease_id, kind, repo, lock, filter, warm, packages, command, predicted_mb, rung, runs, predicted_ms, run_from, floor_mb, below_peak, test_set)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, key.kind, key.repo ?? null, key.lock ?? null, key.filter ?? null, key.warm === null || key.warm === undefined ? null : key.warm ? 1 : 0,
        key.packages ?? null, key.command, memory.mb, memory.rung, memory.runs, run.ms, run.from, floor.floorMb, floor.belowPeak, key.testSet ?? null,
      );
  }

  /**
   * This function reads the last run of the signature of a key with a measured peak (H215). The signature is the kind,
   * the repo, the package filter, the warm state and the command text. It gives `null` when no run of the signature has a peak.
   */
  lastCommandRun(key: JobKey): MeasuredRun | null {
    const warm = key.warm === null || key.warm === undefined ? null : key.warm ? 1 : 0;
    const row = this.#db
      .prepare(
        `SELECT l.id, l.job, l.holder, l.peak_mb, l.ended_at FROM lease_keys k JOIN leases l ON l.id = k.lease_id
         WHERE k.command = ? AND k.kind = ? AND k.repo IS ? AND k.filter IS ? AND k.warm IS ? AND l.peak_mb IS NOT NULL AND l.ended_at IS NOT NULL
         ORDER BY l.ended_at DESC LIMIT 1`,
      )
      .get(key.command, key.kind, key.repo ?? null, key.filter ?? null, warm);
    return row === undefined ? null : toMeasuredRun(row);
  }

  /**
   * This function reads the last run with a measured peak of the same kind and repo whose command has the head (H217). The
   * test of the head is the test of `hasHead`: the words of the head in one row. A key with no repo has no such run.
   */
  lastHeadRun(key: JobKey, head: string): MeasuredRun | null {
    if (key.repo === null || key.repo === undefined) return null;
    const row = this.#db
      .prepare(
        `SELECT l.id, l.job, l.holder, l.peak_mb, l.ended_at FROM lease_keys k JOIN leases l ON l.id = k.lease_id
         WHERE k.kind = ? AND k.repo = ? AND instr(' ' || k.command || ' ', ?) > 0 AND l.peak_mb IS NOT NULL AND l.ended_at IS NOT NULL
         ORDER BY l.ended_at DESC LIMIT 1`,
      )
      .get(key.kind, key.repo, ` ${head} `);
    return row === undefined ? null : toMeasuredRun(row);
  }

  /** This function reads the key of a lease (H78), or gives `null` for a lease with no key. */
  leaseKey(id: string): JobKey | null {
    const row = this.#db.prepare("SELECT * FROM lease_keys WHERE lease_id = ?").get(id);
    return row === undefined ? null : (toKeyRow(row)?.key ?? null);
  }

  /** This function reads the key and the predictions of a lease (H78), or gives `null` for a lease with no key. */
  leaseKeyRow(id: string): LeaseKeyRow | null {
    const row = this.#db.prepare("SELECT * FROM lease_keys WHERE lease_id = ?").get(id);
    return row === undefined ? null : toKeyRow(row);
  }

  /**
   * This function reads the last runs of a scope of a key with a measured peak, the newest first (H78). The rungs `key` and
   * `repo` read 20 runs, and the rung `kind` reads 50. With `sameCommand`, it reads only the runs of the same command.
   */
  keyedRuns(key: JobKey, scope: KeyScope, limit: number = scope === "kind" ? KIND_RUNS : PEAK_RUNS, sameCommand = false): PastRun[] {
    const scoped = keyWhere(key, scope);
    return this.#db
      .prepare(`SELECT ${PAST_RUN} FROM lease_keys k JOIN leases l ON l.id = k.lease_id WHERE ${scoped.where}${sameCommand ? " AND k.command = ?" : ""} AND l.peak_mb IS NOT NULL ORDER BY l.ended_at DESC LIMIT ?`)
      .all(...scoped.values, ...(sameCommand ? [key.command] : []), limit)
      .map(toPastRun);
  }

  /**
   * This function reads the process starts of the last runs of a scope of a key that ended, the newest first (H233). A key
   * with a test set reads only the runs of that set at the scopes `key` and `repo`. The scope `kind` reads each set.
   */
  keyedStarts(key: JobKey, scope: KeyScope, limit: number = scope === "kind" ? KIND_RUNS : PEAK_RUNS): number[] {
    return this.#keyed("l.processes", COUNTED_STARTS, key, scope, limit, scope === "kind" ? null : (key.testSet ?? null));
  }

  /** This function reads the run times in ms of the last runs of a scope of a key that ended with an exit code (H78). The newest run comes first. */
  keyedRunTimes(key: JobKey, scope: KeyScope, limit: number = PEAK_RUNS): number[] {
    return this.#keyed("l.ended_at - l.granted_at", "l.exit_code IS NOT NULL AND l.granted_at IS NOT NULL AND l.ended_at IS NOT NULL", key, scope, limit);
  }

  /** This function reads one column of the last runs of a scope of a key, the newest first. */
  #keyed(column: string, ran: string, key: JobKey, scope: KeyScope, limit: number, testSet: string | null = null): number[] {
    const scoped = keyWhere(key, scope);
    const where = testSet === null ? scoped.where : `${scoped.where} AND k.test_set = ?`;
    const values = testSet === null ? scoped.values : [...scoped.values, testSet];
    return this.#db
      .prepare(`SELECT ${column} AS value FROM lease_keys k JOIN leases l ON l.id = k.lease_id WHERE ${where} AND ${ran} ORDER BY l.ended_at DESC LIMIT ?`)
      .all(...values, limit)
      .map((row) => Number(row["value"]));
  }

  /** This function reads the last runs of a kind and a warm state with a count of packages, over each repo. The fit of H78 uses them. */
  sizedRuns(kind: JobKey["kind"], warm: boolean | null, limit: number = FIT_RUNS): PastRun[] {
    return this.#db
      .prepare(
        `SELECT ${PAST_RUN}, k.packages FROM lease_keys k JOIN leases l ON l.id = k.lease_id
         WHERE k.kind = ? AND k.warm IS ? AND k.packages > 0 AND l.peak_mb IS NOT NULL ORDER BY l.ended_at DESC LIMIT ?`,
      )
      .all(kind, warm === null ? null : warm ? 1 : 0, limit)
      .map((row) => ({ ...toPastRun(row), packages: Number(row["packages"]) }));
  }

  /**
   * This function reads the run times in ms of the last runs of a job that ended with an exit code, the newest first (H178).
   * A run that a signal stopped has no exit code, so its short time does not count. With a holder, only the runs of that holder.
   * With a repo (H78), it leaves out the runs with a key of another repo.
   */
  runTimesOf(job: string, holder?: string, limit: number = PEAK_RUNS, repo: string | null = null): number[] {
    return this.#ofJob("l.ended_at - l.granted_at", "l.exit_code IS NOT NULL AND l.granted_at IS NOT NULL AND l.ended_at IS NOT NULL", job, holder, limit, repo);
  }

  /**
   * This function reads the run times of the last runs with an exit code, the newest first (H184). With an amount of
   * memory, it reads only the runs of the size class of the amount. A class goes from a power of 2 to the next power of 2.
   * For example, the class of 900 MB is above 512 MB, up to 1024 MB. An amount of 0 has its own class: the leases with
   * no memory. Without an amount, it reads the runs of each job.
   */
  runTimesOfSize(memoryMb?: number, limit = 50): number[] {
    const ran = "SELECT ended_at - granted_at AS ran_ms FROM leases WHERE exit_code IS NOT NULL AND granted_at IS NOT NULL AND ended_at IS NOT NULL";
    const memory = "COALESCE(json_extract(amounts, '$.memory'), 0)";
    const order = "ORDER BY ended_at DESC LIMIT ?";
    const top = memoryMb === undefined || memoryMb <= 0 ? 0 : 2 ** Math.ceil(Math.log2(memoryMb));
    const rows = memoryMb === undefined
      ? this.#db.prepare(`${ran} ${order}`).all(limit)
      : top === 0
        ? this.#db.prepare(`${ran} AND ${memory} <= 0 ${order}`).all(limit)
        : this.#db.prepare(`${ran} AND ${memory} > ? AND ${memory} <= ? ${order}`).all(top / 2, top, limit);
    return rows.map((row) => Number(row["ran_ms"]));
  }

  /** This function reads the peak cores of the last runs of a job that ended, the newest first (H23). With a holder, only the runs of that holder. */
  corePeaksOf(job: string, holder?: string, limit = 20): number[] {
    const ran = "SELECT peak_cores FROM leases WHERE job = ? AND peak_cores IS NOT NULL AND ended_at IS NOT NULL";
    const rows = holder === undefined
      ? this.#db.prepare(`${ran} ORDER BY ended_at DESC LIMIT ?`).all(job, limit)
      : this.#db.prepare(`${ran} AND holder = ? ORDER BY ended_at DESC LIMIT ?`).all(job, holder, limit);
    return rows.map((row) => Number(row["peak_cores"]));
  }

  /**
   * This function reads the peak process starts in one minute of the last runs of a job, the newest first (H47). With a
   * holder, only the runs of that holder. A run with no peak, from before H47, gives its average: a lower bound.
   */
  startPeaksOf(job: string, holder?: string, limit: number = SPAWN_RUNS): number[] {
    return this.runStartsOf(job, holder, limit).map((run) => run.peak);
  }

  /**
   * This function reads the start rates of the last runs of a job, the newest first, as `startPeaksOf`. Each run has its
   * peak and its rate over the window of the start cap.
   */
  runStartsOf(job: string, holder?: string, limit: number = SPAWN_RUNS): RunStarts[] {
    const columns = "SELECT peak_starts_per_min, processes, granted_at, ended_at FROM leases";
    const ran = "ended_at IS NOT NULL AND granted_at IS NOT NULL AND (peak_starts_per_min IS NOT NULL OR processes IS NOT NULL)";
    const rows = holder === undefined
      ? this.#db.prepare(`${columns} WHERE job = ? AND ${ran} ORDER BY ended_at DESC LIMIT ?`).all(job, limit)
      : this.#db.prepare(`${columns} WHERE job = ? AND holder = ? AND ${ran} ORDER BY ended_at DESC LIMIT ?`).all(job, holder, limit);
    return rows.map(runStarts);
  }

  /**
   * This function gives the real peak starts in one minute of the last first runs (H197). A first run is a run of a job with
   * no past runs at its request, and with no option of the run. A first run that went above the limit has the class `live` at its
   * end, and it counts too. A run with no peak gives its average rate.
   */
  firstRunPeaks(limit: number = FIRST_RUNS): number[] {
    return this.firstRunStarts(limit).map((run) => run.peak);
  }

  /**
   * This function gives the start rates of the last first runs, as `firstRunPeaks`. Each run has its peak and its rate
   * over the window of the start cap.
   */
  firstRunStarts(limit: number = FIRST_RUNS): RunStarts[] {
    const rows = this.#db
      .prepare(
        `SELECT peak_starts_per_min, processes, granted_at, ended_at FROM leases
         WHERE ended_at IS NOT NULL AND granted_at IS NOT NULL AND (peak_starts_per_min IS NOT NULL OR processes IS NOT NULL)
           AND json_extract(spawn, '$.runs') = 0 AND json_extract(spawn, '$.source') NOT IN ('declared', 'opted-out')
         ORDER BY ended_at DESC LIMIT ?`,
      )
      .all(limit);
    return rows.map(runStarts);
  }

  /** This function reads the capacity of each configured pool. */
  pools(): Record<string, number> {
    const pools: Record<string, number> = {};
    for (const row of this.#db.prepare("SELECT name, capacity FROM pools").all()) pools[String(row["name"])] = Number(row["capacity"]);
    return pools;
  }

  /** This function sets the capacity of a pool. A capacity below 0 removes the pool. */
  setPool(name: string, capacity: number): void {
    if (capacity < 0) this.#db.prepare("DELETE FROM pools WHERE name = ?").run(name);
    else this.#db.prepare("INSERT INTO pools VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET capacity = excluded.capacity").run(name, capacity);
  }

  /** This function reads the servers of the MCP gateway, by name. */
  mcpServers(): Record<string, McpServerSpec> {
    const servers: Record<string, McpServerSpec> = {};
    for (const row of this.#db.prepare("SELECT name, spec FROM mcp_servers").all()) servers[String(row["name"])] = JSON.parse(String(row["spec"])) as McpServerSpec;
    return servers;
  }

  /** This function adds or changes a server of the MCP gateway. `null` removes it. */
  setMcpServer(name: string, spec: McpServerSpec | null): void {
    if (spec === null) this.#db.prepare("DELETE FROM mcp_servers WHERE name = ?").run(name);
    else this.#db.prepare("INSERT INTO mcp_servers VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET spec = excluded.spec").run(name, JSON.stringify(spec));
  }

  /**
   * This function writes one memory sample, the memory of each owner and the measurement of each resource instance at the
   * same time. `writes` gives the MB that each owner wrote in the minute. An owner that wrote with no process at this time
   * gets a row with no memory.
   */
  saveSample(
    at: number,
    memory: SystemMemory,
    owners: readonly OwnerUsage[],
    load?: SessionLoad,
    resources: readonly Measurement[] = [],
    writes: ReadonlyMap<string, { readonly kind: OwnerKind; readonly mb: number }> = new Map(),
    reads: ReadonlyMap<string, { readonly kind: OwnerKind; readonly mb: number }> = new Map(),
    readers: readonly ProcessReads[] = [],
  ): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO memory (at, total_mb, available_mb, commit_mb, commit_limit_mb, kernel_paged_mb, kernel_nonpaged_mb,
           processes, user_objects, gdi_objects) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        at, memory.totalMb, memory.availableMb, memory.commitMb, memory.commitLimitMb, memory.kernelPagedMb, memory.kernelNonpagedMb,
        load?.processes ?? null, load?.userObjects ?? null, load?.gdiObjects ?? null,
      );
    const insert = this.#db.prepare(
      "INSERT OR REPLACE INTO owners (at, owner, kind, private_mb, working_mb, processes, write_mb, read_mb) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const rounded = (mb: number | undefined): number | null => (mb === undefined ? null : Math.round(mb * 1000) / 1000);
    const writeOf = (owner: string): number | null => rounded(writes.get(owner)?.mb);
    const readOf = (owner: string): number | null => rounded(reads.get(owner)?.mb);
    for (const owner of owners) insert.run(at, owner.owner, owner.kind, owner.privateMb, owner.workingMb, owner.processes, writeOf(owner.owner), readOf(owner.owner));
    const listed = new Set(owners.map((owner) => owner.owner));
    for (const [owner, each] of [...writes, ...reads]) {
      if (listed.has(owner)) continue;
      listed.add(owner);
      insert.run(at, owner, each.kind, 0, 0, 0, writeOf(owner), readOf(owner));
    }
    const reader = this.#db.prepare("INSERT OR REPLACE INTO readers (at, pid, name, owner, read_mb) VALUES (?, ?, ?, ?, ?)");
    for (const each of readers) reader.run(at, each.pid, each.name, each.owner, each.mb);
    const level = this.#db.prepare("INSERT OR REPLACE INTO resource_samples VALUES (?, ?, ?, ?, ?)");
    for (const each of resources) level.run(at, each.id, each.capacity, each.used, each.free);
  }

  /**
   * This function reads the measurements of the resource instances from a time to an end time, the oldest first. The end
   * time is not in the window, and by default the window has no end. With a step longer than one minute, each row is the
   * average of the samples of one instance in one step, as in `memorySince`.
   */
  resourcesSince(since: number, stepMs = 0, until: number = NO_END): ResourceRow[] {
    const nullable = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
    const step = Math.floor(stepMs);
    const query =
      step > 60_000
        ? `SELECT CAST(at / ${step} AS INTEGER) * ${step} AS at, id, AVG(capacity) AS capacity, AVG(used) AS used, AVG(free) AS free
           FROM resource_samples WHERE at >= ? AND at < ? GROUP BY CAST(at / ${step} AS INTEGER), id ORDER BY at, id`
        : "SELECT * FROM resource_samples WHERE at >= ? AND at < ? ORDER BY at, id";
    return this.#db.prepare(query).all(since, until).map((row) => ({
      at: Number(row["at"]),
      id: String(row["id"]),
      capacity: nullable(row["capacity"]),
      used: nullable(row["used"]),
      free: nullable(row["free"]),
    }));
  }

  /** This function reads the samples of one resource instance since a time, the oldest first, for example `procs` (H63). */
  resourceSince(id: string, since: number): ResourceRow[] {
    const nullable = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
    return this.#db.prepare("SELECT * FROM resource_samples WHERE at >= ? AND id = ? ORDER BY at").all(since, id).map((row) => ({
      at: Number(row["at"]),
      id: String(row["id"]),
      capacity: nullable(row["capacity"]),
      used: nullable(row["used"]),
      free: nullable(row["free"]),
    }));
  }

  /**
   * This function reads the memory samples from a time to an end time, the oldest first. The end time is not in the
   * window, and by default the window has no end. With a step longer than one minute, each row is the average of the
   * samples of one step, so a long window stays small.
   */
  memorySince(since: number, stepMs = 0, until: number = NO_END): MemoryRow[] {
    const step = Math.floor(stepMs);
    const query =
      step > 60_000
        ? `SELECT CAST(at / ${step} AS INTEGER) * ${step} AS at, AVG(total_mb) AS total_mb, AVG(available_mb) AS available_mb,
             AVG(commit_mb) AS commit_mb, AVG(commit_limit_mb) AS commit_limit_mb, AVG(kernel_paged_mb) AS kernel_paged_mb,
             AVG(kernel_nonpaged_mb) AS kernel_nonpaged_mb, MAX(processes) AS processes, MAX(user_objects) AS user_objects,
             MAX(gdi_objects) AS gdi_objects
           FROM memory WHERE at >= ? AND at < ? GROUP BY CAST(at / ${step} AS INTEGER) ORDER BY at`
        : "SELECT * FROM memory WHERE at >= ? AND at < ? ORDER BY at";
    return this.#db.prepare(query).all(since, until).map((row) => ({
      at: Number(row["at"]),
      totalMb: Number(row["total_mb"]),
      availableMb: Number(row["available_mb"]),
      commitMb: Number(row["commit_mb"]),
      commitLimitMb: Number(row["commit_limit_mb"]),
      kernelPagedMb: Number(row["kernel_paged_mb"]),
      kernelNonpagedMb: Number(row["kernel_nonpaged_mb"]),
      processes: row["processes"] == null ? null : Number(row["processes"]),
      userObjects: row["user_objects"] == null ? null : Number(row["user_objects"]),
      gdiObjects: row["gdi_objects"] == null ? null : Number(row["gdi_objects"]),
    }));
  }

  /**
   * This function reads the owner samples from a time to an end time, the oldest first. The end time is not in the window,
   * and by default the window has no end. A step longer than one minute averages each step.
   */
  ownersSince(since: number, stepMs = 0, until: number = NO_END): OwnerRow[] {
    const step = Math.floor(stepMs);
    const query =
      step > 60_000
        ? `SELECT CAST(at / ${step} AS INTEGER) * ${step} AS at, owner, MAX(kind) AS kind, AVG(private_mb) AS private_mb,
             AVG(working_mb) AS working_mb, MAX(processes) AS processes, SUM(write_mb) AS write_mb, SUM(read_mb) AS read_mb
           FROM owners WHERE at >= ? AND at < ? GROUP BY CAST(at / ${step} AS INTEGER), owner ORDER BY at, private_mb DESC`
        : "SELECT * FROM owners WHERE at >= ? AND at < ? ORDER BY at, private_mb DESC";
    return this.#db.prepare(query).all(since, until).map((row) => ({
      at: Number(row["at"]),
      owner: String(row["owner"]),
      kind: String(row["kind"]) as OwnerKind,
      privateMb: Number(row["private_mb"]),
      workingMb: Number(row["working_mb"]),
      processes: Number(row["processes"]),
      ...(row["write_mb"] == null ? {} : { writeMb: Number(row["write_mb"]) }),
      ...(row["read_mb"] == null ? {} : { readMb: Number(row["read_mb"]) }),
    }));
  }

  /** This function reads the MB that each owner read in each minute since a time, the oldest first. A minute with no reads is absent (H66). */
  readsSince(since: number): CounterRow[] {
    return this.#db.prepare("SELECT at, owner, kind, read_mb FROM owners WHERE at >= ? AND read_mb > 0 ORDER BY at, owner").all(since).map((row) => ({
      at: Number(row["at"]),
      owner: String(row["owner"]),
      kind: String(row["kind"]) as OwnerKind,
      amount: Number(row["read_mb"]),
    }));
  }

  /** This function reads the processes that read much in each minute since a time, the oldest first, and the largest first in a minute (H66). */
  readersSince(since: number): ReaderRow[] {
    return this.#db.prepare("SELECT * FROM readers WHERE at >= ? ORDER BY at, read_mb DESC").all(since).map((row) => ({
      at: Number(row["at"]),
      pid: Number(row["pid"]),
      name: String(row["name"]),
      owner: String(row["owner"]),
      mb: Number(row["read_mb"]),
    }));
  }

  /** This function reads the MB that each owner wrote in each minute since a time, the oldest first. A minute with no writes is absent. */
  writesSince(since: number): CounterRow[] {
    return this.#db.prepare("SELECT at, owner, kind, write_mb FROM owners WHERE at >= ? AND write_mb > 0 ORDER BY at, owner").all(since).map((row) => ({
      at: Number(row["at"]),
      owner: String(row["owner"]),
      kind: String(row["kind"]) as OwnerKind,
      amount: Number(row["write_mb"]),
    }));
  }

  /**
   * This function writes one snapshot of the pool tags. It keeps only the tags of 1 MB or more, because most
   * tags are small. Of the snapshots older than 48 hours, it keeps the first of each hour for 7 days. Thus the table
   * stays small, and the growth over days stays readable (H53). It keeps the first snapshot after the start of Windows
   * at each age, because the growth since the start is the measure of a leak. `prune` still removes old rows.
   */
  savePoolTags(at: number, tags: readonly PoolTag[], bootedAt = 0): void {
    const insert = this.#db.prepare("INSERT OR REPLACE INTO pool_tags VALUES (?, ?, ?, ?)");
    transaction(this.#db, () => {
      const firstAfterBoot = "SELECT COALESCE(MIN(at), -1) FROM pool_tags WHERE at >= ?";
      this.#db
        .prepare(`DELETE FROM pool_tags WHERE at < ? AND at NOT IN (${firstAfterBoot}) AND at NOT IN (SELECT MIN(at) FROM pool_tags GROUP BY at / 3600000)`)
        .run(at - POOL_TAGS_KEEP_MS, bootedAt);
      this.#db.prepare(`DELETE FROM pool_tags WHERE at < ? AND at NOT IN (${firstAfterBoot})`).run(at - POOL_TAGS_HOURLY_KEEP_MS, bootedAt);
      for (const tag of tags) {
        if (tag.nonPagedMb + tag.pagedMb >= 1) insert.run(at, tag.tag, tag.nonPagedMb, tag.pagedMb);
      }
    });
  }

  /**
   * This function reads the snapshots of the pool tags since a time, the oldest first. With a list of tags, it reads
   * only the rows of those tags. Thus a chart of some tags over days reads a small part of the table (H53).
   */
  poolTagsSince(since: number, tags?: readonly string[]): PoolTagSnapshot[] {
    if (tags === undefined) return this.#poolTagSnapshots("SELECT * FROM pool_tags WHERE at >= ? ORDER BY at, tag", [since]);
    if (tags.length === 0) return [];
    const marks = tags.map(() => "?").join(", ");
    return this.#poolTagSnapshots(`SELECT * FROM pool_tags WHERE at >= ? AND tag IN (${marks}) ORDER BY at, tag`, [since, ...tags]);
  }

  /** This function reads the snapshot of the pool tags at a time. It gives `undefined` when the store has no snapshot at that time. */
  poolTagsAt(at: number): PoolTagSnapshot | undefined {
    return this.#poolTagSnapshots("SELECT * FROM pool_tags WHERE at = ? ORDER BY tag", [at])[0];
  }

  /** This function reads the time of each snapshot of the pool tags since a time, the oldest first. */
  poolTagTimes(since: number): number[] {
    return this.#db.prepare("SELECT DISTINCT at FROM pool_tags WHERE at >= ? ORDER BY at").all(since).map((row) => Number(row["at"]));
  }

  /** This function groups the rows of a query of the pool tags into snapshots. The rows come in the order of their time. */
  #poolTagSnapshots(sql: string, params: readonly (number | string)[]): PoolTagSnapshot[] {
    const snapshots: { at: number; tags: Map<string, number>; paged: Map<string, number> }[] = [];
    for (const row of this.#db.prepare(sql).all(...params)) {
      const at = Number(row["at"]);
      let snapshot = snapshots.at(-1);
      if (snapshot?.at !== at) {
        snapshot = { at, tags: new Map(), paged: new Map() };
        snapshots.push(snapshot);
      }
      const tag = String(row["tag"]);
      snapshot.tags.set(tag, Number(row["nonpaged_mb"] ?? 0));
      snapshot.paged.set(tag, Number(row["paged_mb"] ?? 0));
    }
    return snapshots;
  }

  /** This function writes one sleep of the computer (H30). */
  saveSleep(from: number, to: number): void {
    this.#db.prepare("INSERT OR REPLACE INTO sleeps (from_at, to_at) VALUES (?, ?)").run(from, to);
  }

  /** This function reads the sleeps that end after a time and start before an end time, the oldest first. By default, no end. */
  sleepsSince(since: number, until: number = NO_END): Sleep[] {
    return this.#db
      .prepare("SELECT from_at, to_at FROM sleeps WHERE to_at >= ? AND from_at < ? ORDER BY from_at")
      .all(since, until)
      .map((row) => [Number(row["from_at"]), Number(row["to_at"])] as const);
  }

  /** This function reads the owner records of the processes (H48), at most 4096. A record of an older version has the parent 0 (H182). */
  processOwners(): ProcessRecord[] {
    const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
    return this.#db
      .prepare("SELECT pid, created, ppid, parent_created, owner, session, session_id, command, first_seen FROM process_owners LIMIT ?")
      .all(RECORDS_MAX)
      .map((row) => ({
        pid: Number(row["pid"]),
        created: Number(row["created"]),
        ppid: Number(row["ppid"] ?? 0),
        parentCreated: Number(row["parent_created"] ?? 0),
        owner: String(row["owner"]),
        session: text(row["session"]),
        sessionId: text(row["session_id"]),
        command: text(row["command"]),
        firstSeen: Number(row["first_seen"]),
      }));
  }

  /**
   * This function writes the changes of the owner records of one read (H48). One statement removes the records of all the
   * ended processes. A read with no change writes nothing.
   */
  saveProcessOwners(changes: RecordChanges): void {
    if (changes.save.length === 0 && changes.ended.length === 0) return;
    transaction(this.#db, () => {
      if (changes.ended.length > 0) {
        const keys = JSON.stringify(changes.ended.map((record) => `${record.pid}:${record.created}`));
        this.#db.prepare("DELETE FROM process_owners WHERE pid || ':' || created IN (SELECT value FROM json_each(?))").run(keys);
      }
      const insert = this.#db.prepare(
        "INSERT OR REPLACE INTO process_owners (pid, created, ppid, parent_created, owner, session, session_id, command, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const record of changes.save) {
        insert.run(record.pid, record.created, record.ppid, record.parentCreated, record.owner, record.session, record.sessionId, record.command, record.firstSeen);
      }
    });
  }

  /**
   * This function writes the matches of one sample to the shadow log (H183). A process has one row. Each match adds one to
   * its count of samples, and keeps its last memory and its peak. A match also writes the start of its period above the
   * line, because a read below the line starts a new period.
   */
  saveShadow(at: number, matches: readonly ShadowMatch[]): void {
    if (matches.length === 0) return;
    transaction(this.#db, () => {
      const upsert = this.#db.prepare(
        `INSERT INTO reap_shadow (pid, created, name, first_at, last_at, above_since, samples, private_mb, peak_mb, owner, session, session_id, command, stdout)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (pid, created) DO UPDATE SET last_at = excluded.last_at, samples = samples + 1, private_mb = excluded.private_mb,
           peak_mb = max(peak_mb, excluded.private_mb), above_since = excluded.above_since, session = excluded.session, session_id = excluded.session_id,
           stdout = excluded.stdout`,
      );
      for (const each of matches) {
        upsert.run(each.pid, each.created, each.name, at, at, each.aboveSince, each.privateMb, each.privateMb, each.owner, each.session, each.sessionId, each.command, each.stdout);
      }
    });
  }

  /** This function reads the shadow log (H183), the newest last match first, at most `REAP_ROWS_MAX` rows. */
  reapShadow(): ShadowRow[] {
    return this.#db.prepare("SELECT * FROM reap_shadow ORDER BY last_at DESC LIMIT ?").all(REAP_ROWS_MAX).map(shadowRow);
  }

  /** This function counts all the cases of the shadow log for the gate of the automatic reap, with no limit of rows. */
  shadowTally(): ShadowTally {
    const row = this.#db
      .prepare(
        `SELECT min(first_at) AS first_at, count(*) AS cases, count(*) FILTER (WHERE verdict = 'right') AS right_cases, count(*) FILTER (WHERE verdict = 'wrong') AS wrong,
           count(*) FILTER (WHERE verdict IS NULL AND auto_at IS NULL) AS unread FROM reap_shadow`,
      )
      .get();
    const first = row?.["first_at"];
    return {
      firstAt: first === null || first === undefined ? null : Number(first),
      cases: Number(row?.["cases"] ?? 0),
      right: Number(row?.["right_cases"] ?? 0),
      wrong: Number(row?.["wrong"] ?? 0),
      unread: Number(row?.["unread"] ?? 0),
    };
  }

  /**
   * This function gives the case of a process ID for a verdict: the newest case with no verdict, or else the newest case.
   * Two processes in the log can have the same ID.
   */
  shadowCase(pid: number): ShadowRow | null {
    const row = this.#db.prepare("SELECT * FROM reap_shadow WHERE pid = ? ORDER BY verdict IS NOT NULL, last_at DESC LIMIT 1").get(pid);
    return row === undefined ? null : shadowRow(row);
  }

  /** This function writes the verdict on one case of the shadow log. The last verdict counts. */
  saveVerdict(pid: number, created: number, verdict: ShadowVerdict, by: string | null, at: number): void {
    this.#db.prepare("UPDATE reap_shadow SET verdict = ?, verdict_by = ?, verdict_at = ? WHERE pid = ? AND created = ?").run(verdict, by, at, pid, created);
  }

  /** This function writes the time at which the automatic reap stopped the process of one case. */
  saveAutoReap(pid: number, created: number, at: number): void {
    this.#db.prepare("UPDATE reap_shadow SET auto_at = ? WHERE pid = ? AND created = ?").run(at, pid, created);
  }

  /** This function writes one row of the reap log (H183). */
  saveReap(entry: ReapEntry): void {
    this.#db
      .prepare("INSERT INTO reap_log (at, pid, created, name, session, session_id, by_name, by_id, action, private_mb, command, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(entry.at, entry.pid, entry.created, entry.name, entry.session, entry.sessionId, entry.by, entry.byId, entry.action, entry.privateMb, entry.command, entry.result);
  }

  /** This function reads the reap log (H183), the newest first, at most `REAP_ROWS_MAX` rows. */
  reapLog(): ReapEntry[] {
    return this.#db.prepare("SELECT * FROM reap_log ORDER BY at DESC, id DESC LIMIT ?").all(REAP_ROWS_MAX).map(reapEntry);
  }

  /**
   * This function reads the requests of the reap log at or after a time (H183). They are the rows with the action
   * `asked` or `needs-owner`, the newest first. A restart of the daemon reads them to show the alerts of the requests again.
   */
  reapRequests(since: number): ReapEntry[] {
    return this.#db
      .prepare("SELECT * FROM reap_log WHERE at >= ? AND action IN ('asked', 'needs-owner') ORDER BY at DESC, id DESC")
      .all(since)
      .map(reapEntry);
  }

  /** This function adds the git starts of the last minute to the counts of their hours. */
  addGitStarts(rows: readonly GitStarts[], counted: { readonly from: number; readonly to: number } | null): void {
    if (rows.length === 0 && counted === null) return;
    const time = this.#db.prepare("INSERT INTO git_hours (hour, ms) VALUES (?, ?) ON CONFLICT (hour) DO UPDATE SET ms = ms + excluded.ms");
    const add = this.#db.prepare(
      `INSERT INTO git_starts (hour, owner, caller, nested, command, starts) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (hour, owner, caller, nested, command) DO UPDATE SET starts = starts + excluded.starts`,
    );
    transaction(this.#db, () => {
      for (const row of rows) add.run(row.hour, row.owner, row.caller, row.nested ? 1 : 0, row.command, row.starts);
      for (let at = counted?.from ?? 0; counted !== null && at < counted.to; ) {
        const hour = Math.floor(at / GIT_HOUR_MS) * GIT_HOUR_MS;
        const end = Math.min(counted.to, hour + GIT_HOUR_MS);
        time.run(hour, Math.round(end - at));
        at = end;
      }
    });
  }

  /** This function removes the git starts of the hours before `before`. */
  pruneGitStarts(before: number): void {
    this.#db.prepare("DELETE FROM git_starts WHERE hour < ?").run(before);
    this.#db.prepare("DELETE FROM git_hours WHERE hour < ?").run(before);
  }

  /** This function writes the measured use of each granted lease at one memory sample, in MB. */
  saveLeaseUse(at: number, uses: ReadonlyMap<string, number>): void {
    if (uses.size === 0) return;
    const insert = this.#db.prepare("INSERT OR REPLACE INTO lease_use (lease_id, at, mb) VALUES (?, ?, ?)");
    transaction(this.#db, () => {
      for (const [id, mb] of uses) insert.run(id, at, Math.round(mb));
    });
  }

  /**
   * This function gives the measured use of the leases from `since` on, the newest row first. The job, the holder and the
   * granted memory come from the row of the lease.
   */
  leaseUseRows(options: LeaseUseQuery): LeaseUseRow[] {
    return this.#db
      .prepare(
        `SELECT u.at, u.lease_id, l.holder, l.job, json_extract(l.amounts, '$.memory') AS granted_mb, u.mb FROM lease_use u JOIN leases l ON l.id = u.lease_id
         WHERE u.at >= ? AND (? IS NULL OR u.lease_id = ?) AND (? IS NULL OR l.holder = ?) ORDER BY u.at DESC, u.lease_id LIMIT ?`,
      )
      .all(options.since, options.lease ?? null, options.lease ?? null, options.holder ?? null, options.holder ?? null, options.limit ?? -1)
      .map((row) => ({
        at: Number(row["at"]),
        lease: String(row["lease_id"]),
        holder: String(row["holder"]),
        job: String(row["job"]),
        grantedMb: Number(row["granted_mb"] ?? 0),
        usedMb: Number(row["mb"]),
      }));
  }

  /** This function gives the size of the table of the use of the leases. */
  leaseUseTable(): LeaseUseTable {
    const rows = Number(this.#db.prepare("SELECT COUNT(*) AS rows FROM lease_use").get()?.["rows"] ?? 0);
    const bytes = bytesOfTable(() => Number(this.#db.prepare("SELECT SUM(pgsize) AS bytes FROM dbstat WHERE name = 'lease_use'").get()?.["bytes"] ?? 0));
    return { rows, bytes, lawBytes: rows * LEASE_USE_ROW_BYTES };
  }

  /** This function writes one sample of the processes with the most open files. */
  saveOpenFiles(rows: readonly OpenFilesRow[]): void {
    if (rows.length === 0) return;
    const insert = this.#db.prepare("INSERT OR REPLACE INTO open_files (at, pid, name, created, files, owner, holder) VALUES (?, ?, ?, ?, ?, ?, ?)");
    transaction(this.#db, () => {
      for (const row of rows) insert.run(row.at, row.pid, row.name, row.created, row.files, row.owner, row.holder);
    });
  }

  /** This function reads the samples of the open files at or after a time, the newest first. In a sample, the most files come first. */
  openFilesSince(since: number, limit: number): OpenFilesRow[] {
    return this.#db
      .prepare("SELECT * FROM open_files WHERE at >= ? ORDER BY at DESC, files DESC LIMIT ?")
      .all(since, limit)
      .map((row) => ({
        at: Number(row["at"]),
        pid: Number(row["pid"]),
        name: String(row["name"]),
        created: Number(row["created"]),
        files: Number(row["files"]),
        owner: String(row["owner"]),
        holder: row["holder"] === null ? null : String(row["holder"]),
      }));
  }

  /** This function gives the bytes of each owner since a time, the part with no owner, and the holder with the most open files. */
  ioWindow(since: number): IoWindow {
    const minutes = Number(this.#db.prepare("SELECT COUNT(DISTINCT at) AS minutes FROM owners WHERE at >= ?").get(since)?.["minutes"] ?? 0);
    const owners = this.#db
      .prepare("SELECT owner, COALESCE(SUM(read_mb), 0) AS read_mb, COALESCE(SUM(write_mb), 0) AS write_mb FROM owners WHERE at >= ? GROUP BY owner")
      .all(since)
      .map((row) => ({ owner: String(row["owner"]), readMb: Number(row["read_mb"]), writeMb: Number(row["write_mb"]) }));
    const files = this.#db
      .prepare(
        `SELECT at, COALESCE(holder, owner) AS file_holder, SUM(files) AS files, COUNT(*) AS processes FROM open_files
         WHERE at >= ? GROUP BY at, file_holder ORDER BY SUM(files) DESC, at DESC, file_holder LIMIT 1`,
      )
      .get(since);
    const most = files === undefined ? null : { at: Number(files["at"]), holder: String(files["file_holder"]), files: Number(files["files"]), processes: Number(files["processes"]) };
    return ioWindow(since, minutes, owners, most);
  }

  /**
   * This function writes the list of the safe stop and the record of its change in one transaction. Thus no change of the
   * list is without its record. `null` removes the setting. A change with the same programs has no record.
   */
  saveSafeStopImages(images: readonly string[] | null, change: SafeStopListChange | null): void {
    transaction(this.#db, () => {
      this.setConfig("safeStopImages", images === null ? null : JSON.stringify(images));
      if (change === null) return;
      this.#db
        .prepare("INSERT INTO safe_stop_changes (at, by, before, after, ask, ask_file, answered_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(change.at, change.by, JSON.stringify(change.before), JSON.stringify(change.after), change.ask, change.askFile, change.answeredBy);
    });
  }

  /** This function reads the changes of the list of the safe stop, the newest first, at most `REAP_ROWS_MAX` rows. */
  safeStopListChanges(): SafeStopListChange[] {
    const textOrNull = (value: unknown): string | null => (value === null ? null : String(value));
    return this.#db
      .prepare("SELECT * FROM safe_stop_changes ORDER BY id DESC LIMIT ?")
      .all(REAP_ROWS_MAX)
      .map((row) => ({
        at: Number(row["at"]),
        by: textOrNull(row["by"]),
        before: JSON.parse(String(row["before"])) as string[],
        after: JSON.parse(String(row["after"])) as string[],
        ask: textOrNull(row["ask"]),
        askFile: textOrNull(row["ask_file"]),
        answeredBy: textOrNull(row["answered_by"]),
      }));
  }

  /** This function writes one record of the safe stop. */
  saveSafeStop(record: SafeStopRecord): void {
    this.#db
      .prepare("INSERT INTO safe_stops (at, image, pid, created, handles, handles_per_second, free_commit_mb, commit_limit_mb, outcome, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(record.at, record.image, record.pid, record.created, record.handles, record.handlesPerSecond, record.freeCommitMb, record.commitLimitMb, record.outcome, record.reason);
  }

  /** This function reads the records of the safe stop, the newest first, at most `REAP_ROWS_MAX` rows. */
  safeStops(): SafeStopRecord[] {
    return this.#db
      .prepare("SELECT * FROM safe_stops ORDER BY at DESC, id DESC LIMIT ?")
      .all(REAP_ROWS_MAX)
      .map((row) => ({
        at: Number(row["at"]),
        image: String(row["image"]),
        pid: Number(row["pid"]),
        created: Number(row["created"]),
        handles: Number(row["handles"]),
        handlesPerSecond: row["handles_per_second"] === null ? null : Number(row["handles_per_second"]),
        freeCommitMb: Number(row["free_commit_mb"]),
        commitLimitMb: Number(row["commit_limit_mb"]),
        outcome: String(row["outcome"]) as SafeStopOutcome,
        reason: String(row["reason"]),
      }));
  }

  /** This function writes one refusal of the floor of a command (H218). */
  saveFloorRefusal(entry: FloorRefusal): void {
    const { kind, repo, filter, warm, command } = entry.signature;
    this.#db
      .prepare("INSERT INTO floor_refusals (at, holder, job, kind, repo, filter, warm, command, stated_mb, floor_mb, peak_mb) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(entry.at, entry.holder, entry.job, kind, repo ?? null, filter ?? null, warm === null || warm === undefined ? null : warm ? 1 : 0, command, entry.statedMb, entry.floorMb, entry.peakMb);
  }

  /** This function gives the refusals of the floor of a command at or after a time, the oldest first (H218). */
  floorRefusals(since: number): FloorRefusal[] {
    return floorRefusals(this.#db, since);
  }

  /** This function writes one row of the log of the refusals of long native paths (H203). */
  saveNativeRefusal(entry: NativeRefusalEntry): void {
    this.#db
      .prepare("INSERT INTO native_refusals (at, source, session, session_id, folder, nt_length, path_limit, basis) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(entry.at, entry.source, entry.session, entry.sessionId, entry.folder, entry.ntLength, entry.limit, entry.basis);
  }

  /**
   * This function counts the refusals of long native paths (H203) at or after `from` and before `to`, for each session and
   * source. The session with the most refusals comes first. A refusal with no known session counts under the session `null`.
   */
  nativeRefusalCounts(from: number, to: number): NativeRefusalCount[] {
    return this.#db
      .prepare(
        `SELECT session, source, COUNT(*) AS refusals, COUNT(DISTINCT folder) AS folders, MAX(nt_length) AS longest,
         MIN(at) AS first_at, MAX(at) AS last_at FROM native_refusals WHERE at >= ? AND at < ?
         GROUP BY session, source ORDER BY refusals DESC, session`,
      )
      .all(from, to)
      .map((row) => ({
        session: row["session"] === null || row["session"] === undefined ? null : String(row["session"]),
        source: row["source"] === "run" ? "run" : "hook",
        refusals: Number(row["refusals"]),
        folders: Number(row["folders"]),
        longest: Number(row["longest"]),
        firstAt: Number(row["first_at"]),
        lastAt: Number(row["last_at"]),
      }));
  }

  /** This function adds one check of the gate of long native paths to the counter of its session, source and UTC day. */
  countNativeCheck(entry: NativeCheckEntry): void {
    this.#db
      .prepare(
        `INSERT INTO native_checks (day, source, session, checks, refused) VALUES (?, ?, ?, 1, ?) ON CONFLICT (day, source, session)
         DO UPDATE SET checks = checks + 1, refused = refused + excluded.refused`,
      )
      .run(Math.floor(entry.at / CHECK_DAY_MS), entry.source, entry.session ?? "", entry.refused ? 1 : 0);
  }

  /**
   * This function gives the checks and the refusals of each session and source, for each UTC day that the range from `from`
   * to `to` touches. The largest rate comes first. The counter has one row for each day, so a range counts whole days.
   */
  nativeCheckCounts(from: number, to: number): NativeCheckCount[] {
    return this.#db
      .prepare(
        `SELECT session, source, SUM(checks) AS checks, SUM(refused) AS refused, MIN(day) AS first_day, MAX(day) AS last_day
         FROM native_checks WHERE day >= ? AND day < ? GROUP BY session, source
         ORDER BY CAST(SUM(refused) AS REAL) / SUM(checks) DESC, SUM(checks) DESC, session, source`,
      )
      .all(Math.floor(from / CHECK_DAY_MS), Math.ceil(to / CHECK_DAY_MS))
      .map((row) => ({
        session: row["session"] === "" ? null : String(row["session"]),
        source: row["source"] === "run" ? "run" : "hook",
        checks: Number(row["checks"]),
        refused: Number(row["refused"]),
        rate: Number(row["refused"]) / Number(row["checks"]),
        from: Number(row["first_day"]) * CHECK_DAY_MS,
        to: (Number(row["last_day"]) + 1) * CHECK_DAY_MS,
      }));
  }

  /** This function opens the record of a hold of the start cap (H294). A second open of the same lease changes nothing. */
  openCapHold(hold: Pick<StartCapHold, "leaseId" | "job" | "holder" | "since" | "reason">): void {
    this.#db
      .prepare("INSERT OR IGNORE INTO start_cap_holds (lease_id, job, holder, since, reason) VALUES (?, ?, ?, ?, ?)")
      .run(hold.leaseId, redactCommand(hold.job), hold.holder, hold.since, hold.reason);
  }

  /** This function closes the open record of a hold of the start cap (H294). A closed record does not change. */
  closeCapHold(leaseId: string, until: number, outcome: StartCapHoldOutcome): void {
    this.#db.prepare("UPDATE start_cap_holds SET until = ?, outcome = ? WHERE lease_id = ? AND until IS NULL").run(until, outcome, leaseId);
  }

  /**
   * This function reads the open holds of the start cap (H294), in the order of `capHoldsSince`. A restart of the daemon
   * reads them to keep the start of each wait.
   */
  openCapHolds(): StartCapHold[] {
    return this.#db.prepare(`SELECT * FROM start_cap_holds WHERE until IS NULL ORDER BY ${CAP_HOLD_ORDER}`).all().map(capHold);
  }

  /** This function gives the time of the last grant with a pass of the start cap (H294), or `null`. */
  lastCapPassAt(): number | null {
    const row = this.#db.prepare("SELECT MAX(until) AS at FROM start_cap_holds WHERE outcome = 'passed'").get();
    return row === undefined || row["at"] === null || row["at"] === undefined ? null : Number(row["at"]);
  }

  /**
   * This function reads the holds of the start cap (H294) that started at or after a time and before the end time. The end
   * time is not in the window, and by default the window has no end. The order is `CAP_HOLD_ORDER`: the start of the wait,
   * then the end of the wait with the open holds last, then the lease id. Thus each reader gets one order.
   */
  capHoldsSince(since: number, until: number = Number.MAX_SAFE_INTEGER): StartCapHold[] {
    return this.#db.prepare(`SELECT * FROM start_cap_holds WHERE since >= ? AND since < ? ORDER BY ${CAP_HOLD_ORDER}`).all(since, until).map(capHold);
  }

  /** This function writes the memory peaks of one minute (H62 part 5). Each command gets a mark in place of each secret (H186). */
  saveMemoryPeaks(at: number, peaks: readonly MemoryPeak[]): void {
    if (peaks.length === 0) return;
    const insert = this.#db.prepare(
      "INSERT OR REPLACE INTO memory_peaks (at, kind, key, name, owner, pid, created, lease, peak_mb) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const holder = this.#db.prepare(
      `INSERT INTO peak_holders (kind, key, command, last_at) VALUES (?, ?, ?, ?) ON CONFLICT (kind, key)
       DO UPDATE SET last_at = excluded.last_at, command = COALESCE(excluded.command, peak_holders.command)`,
    );
    transaction(this.#db, () => {
      for (const peak of peaks) {
        insert.run(at, peak.kind, peak.key, peak.name, peak.owner, peak.pid, peak.created, peak.lease, Math.round(peak.peakMb * 10) / 10);
        holder.run(peak.kind, peak.key, peak.command === null ? null : redactCommand(peak.command), at);
      }
    });
  }

  /**
   * This function gives the holders of the memory peaks since a time, the largest peak first (H62 part 5). Each holder
   * gives the row of its largest peak, its first and its last minute, and its count of minutes. `minMb` keeps only the
   * minutes with a peak of that amount or more. `lease` keeps only the minutes of one lease.
   */
  peaksSince(since: number, options: { readonly minMb?: number; readonly lease?: string | undefined; readonly limit?: number } = {}): PeakSummary[] {
    const lease = options.lease === undefined ? "" : "AND lease = ?";
    const args: (number | string)[] = [since, options.minMb ?? 0, ...(options.lease === undefined ? [] : [options.lease]), options.limit ?? 50];
    return this.#db
      .prepare(
        `SELECT p.*, h.command AS command FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY kind, key ORDER BY peak_mb DESC, at) AS n,
             MIN(at) OVER (PARTITION BY kind, key) AS first_at, MAX(at) OVER (PARTITION BY kind, key) AS last_at,
             COUNT(*) OVER (PARTITION BY kind, key) AS minutes
           FROM memory_peaks WHERE at >= ? AND peak_mb >= ? ${lease}
         ) AS p LEFT JOIN peak_holders AS h ON h.kind = p.kind AND h.key = p.key
         WHERE p.n = 1 ORDER BY p.peak_mb DESC, p.at LIMIT ?`,
      )
      .all(...args)
      .map((row) => ({
        ...peakOf(row),
        at: Number(row["at"]),
        firstAt: Number(row["first_at"]),
        lastAt: Number(row["last_at"]),
        minutes: Number(row["minutes"]),
      }));
  }

  /** This function gives the minutes of one holder since a time, the oldest first (H62 part 5). */
  peakTrail(kind: PeakKind, key: string, since: number): PeakPoint[] {
    return this.#db
      .prepare("SELECT at, peak_mb, lease FROM memory_peaks WHERE kind = ? AND key = ? AND at >= ? ORDER BY at")
      .all(kind, key, since)
      .map((row) => ({ at: Number(row["at"]), peakMb: Number(row["peak_mb"]), lease: row["lease"] === null || row["lease"] === undefined ? null : String(row["lease"]) }));
  }

  /**
   * This function removes the samples older than a time, and the leases that ended before the second time. The closed
   * holds of the start cap (H294) go with the leases. The growths of the long leases also go with them, and each resource
   * keeps only its last `HOLD_GROWTHS_KEPT` growths. The second time is the first time by default. The rows of the
   * shadow log, of the reap log (H183) and of the safe stop go before the third time. The refusals (H203) and their checks
   * also go before it. The third time is the second time by default.
   */
  prune(before: number, leasesBefore: number = before, reapBefore: number = leasesBefore): void {
    this.#db.prepare("DELETE FROM sleeps WHERE to_at < ?").run(before);
    this.#db.prepare("DELETE FROM memory WHERE at < ?").run(before);
    this.#db.prepare("DELETE FROM owners WHERE at < ?").run(before);
    this.#db.prepare("DELETE FROM readers WHERE at < ?").run(before);
    this.#db.prepare("DELETE FROM pool_tags WHERE at < ?").run(before);
    this.#db.prepare("DELETE FROM open_files WHERE at < ?").run(before);
    this.#db.prepare("DELETE FROM lease_use WHERE at < ?").run(before);
    this.#db.prepare("DELETE FROM resource_samples WHERE at < ?").run(before);
    this.#db.prepare("DELETE FROM memory_peaks WHERE at < ?").run(before);
    this.#db.prepare("DELETE FROM peak_holders WHERE last_at < ?").run(before);
    this.#db.prepare("DELETE FROM leases WHERE ended_at IS NOT NULL AND ended_at < ?").run(leasesBefore);
    this.#db.prepare("DELETE FROM lease_keys WHERE lease_id NOT IN (SELECT id FROM leases)").run();
    this.#db.prepare("DELETE FROM lease_waits WHERE lease_id NOT IN (SELECT id FROM leases)").run();
    // The margin of the long holds reads only the last `HOLD_GROWTHS_KEPT` growths of each resource.
    this.#db.prepare("DELETE FROM hold_growths WHERE ended_at < ?").run(leasesBefore);
    this.#db
      .prepare("DELETE FROM hold_growths WHERE rowid IN (SELECT id FROM (SELECT rowid AS id, ROW_NUMBER() OVER (PARTITION BY resource ORDER BY ended_at DESC, rowid DESC) AS place FROM hold_growths) WHERE place > ?)")
      .run(HOLD_GROWTHS_KEPT);
    this.#db.prepare("DELETE FROM lease_peaks WHERE lease_id NOT IN (SELECT id FROM leases WHERE state = 'granted')").run();
    this.#db.prepare("DELETE FROM reap_shadow WHERE last_at < ?").run(reapBefore);
    this.#db.prepare("DELETE FROM reap_log WHERE at < ?").run(reapBefore);
    this.#db.prepare("DELETE FROM safe_stops WHERE at < ?").run(reapBefore);
    this.#db.prepare("DELETE FROM native_refusals WHERE at < ?").run(reapBefore);
    this.#db.prepare("DELETE FROM native_checks WHERE (day + 1) * ? <= ?").run(CHECK_DAY_MS, reapBefore);
    this.#db.prepare("DELETE FROM start_cap_holds WHERE until IS NOT NULL AND until < ?").run(leasesBefore);
    this.#db.prepare("DELETE FROM floor_refusals WHERE at < ?").run(leasesBefore);
  }

  /** This function closes the database. */
  close(): void {
    this.#db.close();
  }
}

const CAP_HOLD_OUTCOMES: readonly StartCapHoldOutcome[] = ["granted", "passed", "ended", "restart", "refused"];

/** This function gives the start rates of the run of one row of the table of the leases. A run with no peak has its average rate. */
function runStarts(row: Record<string, unknown>): RunStarts {
  const processes = row["processes"] === null || row["processes"] === undefined ? null : Number(row["processes"]);
  const stored = row["peak_starts_per_min"];
  const peak = stored === null || stored === undefined ? averageRate(processes ?? 0, Number(row["ended_at"]) - Number(row["granted_at"])) : Number(stored);
  return { peak, window: windowStartRate(peak, processes) };
}

/** This function gives the hold of one row of the table of the holds of the start cap (H294). */
function capHold(row: Record<string, unknown>): StartCapHold {
  const outcome = CAP_HOLD_OUTCOMES.find((each) => each === row["outcome"]) ?? null;
  const until = row["until"] === null || row["until"] === undefined ? null : Number(row["until"]);
  return { leaseId: String(row["lease_id"]), job: String(row["job"]), holder: String(row["holder"]), since: Number(row["since"]), until, outcome, reason: String(row["reason"]) };
}

/** This function gives the peak of one row of the table of the memory peaks (H62 part 5). */
function peakOf(row: Record<string, unknown>): MemoryPeak {
  const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
  const number = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
  return {
    kind: row["kind"] === "container" ? "container" : "process",
    key: String(row["key"]),
    name: String(row["name"]),
    owner: text(row["owner"]),
    pid: number(row["pid"]),
    created: number(row["created"]),
    lease: text(row["lease"]),
    peakMb: Number(row["peak_mb"]),
    command: text(row["command"]),
  };
}

/** This function gives the case of one row of the shadow log (H183). */
function shadowRow(row: Record<string, unknown>): ShadowRow {
  const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
  const time = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
  return {
    pid: Number(row["pid"]),
    created: Number(row["created"]),
    name: String(row["name"]),
    firstAt: Number(row["first_at"]),
    lastAt: Number(row["last_at"]),
    aboveSince: Number(row["above_since"]),
    samples: Number(row["samples"]),
    privateMb: Number(row["private_mb"]),
    peakMb: Number(row["peak_mb"]),
    owner: String(row["owner"]),
    session: text(row["session"]),
    sessionId: text(row["session_id"]),
    command: text(row["command"]),
    stdout: String(row["stdout"]) as StdoutKind,
    verdict: row["verdict"] === "right" || row["verdict"] === "wrong" ? row["verdict"] : null,
    verdictBy: text(row["verdict_by"]),
    verdictAt: time(row["verdict_at"]),
    autoAt: time(row["auto_at"]),
  };
}

/** This function gives the entry of one row of the reap log (H183). */
function reapEntry(row: Record<string, unknown>): ReapEntry {
  const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
  return {
    at: Number(row["at"]),
    pid: Number(row["pid"]),
    created: Number(row["created"]),
    name: String(row["name"]),
    session: text(row["session"]),
    sessionId: text(row["session_id"]),
    by: text(row["by_name"]),
    byId: text(row["by_id"]),
    action: String(row["action"]) as ReapAction,
    privateMb: Number(row["private_mb"]),
    command: text(row["command"]),
    result: String(row["result"]),
  };
}

/** This function reads the number of the last decision on a lease from its row. A row of an older version has none. */
function grantNumberOfRow(row: Record<string, unknown>): { number?: GrantNumber } {
  const epoch = row["number_epoch"];
  const seq = row["number_seq"];
  if (epoch === null || epoch === undefined || seq === null || seq === undefined) return {};
  return { number: { epoch: Number(epoch), seq: Number(seq) } };
}

function toLease(row: Record<string, unknown>): Lease {
  const nullable = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
  return {
    id: String(row["id"]),
    holder: String(row["holder"]),
    job: String(row["job"]),
    amounts: JSON.parse(String(row["amounts"])) as Amounts,
    priority: Number(row["priority"]),
    pid: nullable(row["pid"]),
    ttlMs: Number(row["ttl_ms"]),
    state: String(row["state"]) as LeaseState,
    requestedAt: Number(row["requested_at"]),
    grantedAt: nullable(row["granted_at"]),
    endedAt: nullable(row["ended_at"]),
    heartbeatAt: Number(row["heartbeat_at"]),
    reason: row["reason"] === null || row["reason"] === undefined ? null : String(row["reason"]),
    peakMb: nullable(row["peak_mb"]),
    ...(row["usage"] === null || row["usage"] === undefined ? {} : { usage: JSON.parse(String(row["usage"])) as JobUsage }),
    ...(row["exit_code"] === null || row["exit_code"] === undefined ? {} : { exitCode: Number(row["exit_code"]) }),
    ...(row["signal"] === null || row["signal"] === undefined ? {} : { signal: String(row["signal"]) }),
    ...(row["log"] === null || row["log"] === undefined ? {} : { log: String(row["log"]) }),
    ...(row["processes"] === null || row["processes"] === undefined ? {} : { processes: Number(row["processes"]) }),
    ...(row["peak_starts_per_min"] === null || row["peak_starts_per_min"] === undefined ? {} : { peakStartsPerMin: Number(row["peak_starts_per_min"]) }),
    ...(row["spawn"] === null || row["spawn"] === undefined ? {} : { spawn: JSON.parse(String(row["spawn"])) as SpawnClass }),
    ...(row["conditions"] === null || row["conditions"] === undefined ? {} : { conditions: JSON.parse(String(row["conditions"])) as LeaseConditions }),
    ...(row["conditions_met_at"] === null || row["conditions_met_at"] === undefined ? {} : { conditionsMetAt: Number(row["conditions_met_at"]) }),
    ...(row["unmet"] === null || row["unmet"] === undefined ? {} : { unmet: JSON.parse(String(row["unmet"])) as UnmetCondition }),
    ...(row["cpu_cap"] === null || row["cpu_cap"] === undefined ? {} : { cpuCap: Number(row["cpu_cap"]) }),
    ...(row["disk_cap"] === null || row["disk_cap"] === undefined ? {} : { diskCap: JSON.parse(String(row["disk_cap"])) as LeaseDiskCap }),
    ...(row["peak_cores"] === null || row["peak_cores"] === undefined ? {} : { peakCores: Number(row["peak_cores"]) }),
    ...(row["peak_gpu_mb"] === null || row["peak_gpu_mb"] === undefined ? {} : { peakGpuMb: Number(row["peak_gpu_mb"]) }),
    ...(row["programs"] === null || row["programs"] === undefined ? {} : { programs: JSON.parse(String(row["programs"])) as ProgramStarts[] }),
    ...(row["cancelled_by"] === null || row["cancelled_by"] === undefined ? {} : { cancelledBy: String(row["cancelled_by"]) }),
    ...(row["folder"] === null || row["folder"] === undefined ? {} : { folder: String(row["folder"]) }),
    ...(row["loan_ms"] === null || row["loan_ms"] === undefined ? {} : { loanMs: Number(row["loan_ms"]) }),
    ...(row["start_budget"] === null || row["start_budget"] === undefined ? {} : { startBudget: Number(row["start_budget"]) }),
    ...(row["loan"] === null || row["loan"] === undefined ? {} : { loan: JSON.parse(String(row["loan"])) as Loan }),
    ...(row["parent"] === null || row["parent"] === undefined ? {} : { parent: String(row["parent"]) }),
    ...(row["claim"] === null || row["claim"] === undefined ? {} : { claim: Number(row["claim"]) }),
    ...(row["item"] === null || row["item"] === undefined ? {} : { item: String(row["item"]) }),
    ...(Number(row["detached"]) === 1 ? { detached: true } : {}),
    ...(row["waited_ms"] === null || row["waited_ms"] === undefined ? {} : { waitedMs: Number(row["waited_ms"]) }),
    ...(row["gave_back"] === null || row["gave_back"] === undefined ? {} : { gaveBack: JSON.parse(String(row["gave_back"])) as GivenBack }),
    ...grantNumberOfRow(row),
    ...(row["kind"] === null || row["kind"] === undefined ? {} : { kind: String(row["kind"]) }),
    ...(row["place_at"] === null || row["place_at"] === undefined ? {} : { placeAt: Number(row["place_at"]) }),
    ...(row["requeue"] === null || row["requeue"] === undefined ? {} : { requeue: String(row["requeue"]) }),
    ...(row["chain_mb"] === null || row["chain_mb"] === undefined ? {} : { chainMb: JSON.parse(String(row["chain_mb"])) as Record<string, number> }),
  };
}

/**
 * This function reads the 1-minute samples of resource instances from `from` to `to` from a store file, the oldest
 * first (H199). It opens the file read-only, so a command reads the samples with no daemon. `ids` limits the instances.
 * An id that ends with `:` gives each instance of that kind, for example `drive:`.
 */
export function readResourceSamples(path: string, from: number, to: number, ids: readonly string[] | null = null): ResourceRow[] {
  const db = openDatabase(path, { readOnly: true, busyTimeoutMs: 2000 });
  try {
    // An id that ends with ":" is the start of the ids of a kind. The other ids are exact.
    const only = ids === null ? "" : ` AND (${ids.length === 0 ? "0" : ids.map((id) => (id.endsWith(":") ? "substr(id, 1, length(?)) = ?" : "id = ?")).join(" OR ")})`;
    const names = (ids ?? []).flatMap((id) => (id.endsWith(":") ? [id, id] : [id]));
    const rows = db.prepare(`SELECT at, id, capacity, used, free FROM resource_samples WHERE at >= ? AND at <= ?${only} ORDER BY at, id`).all(from, to, ...names);
    const nullable = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
    return rows.map((row) => ({ at: Number(row["at"]), id: String(row["id"]), capacity: nullable(row["capacity"]), used: nullable(row["used"]), free: nullable(row["free"]) }));
  } finally {
    db.close();
  }
}

/** This function reads the path of the role registry from a store file, or `null` with no setting. It opens the file read-only. */
export function readRolesFile(path: string): string | null {
  const db = openDatabase(path, { readOnly: true, busyTimeoutMs: 2000 });
  try {
    const row = db.prepare("SELECT value FROM settings WHERE name = 'rolesFile'").get();
    return row === undefined ? null : String(row["value"]);
  } finally {
    db.close();
  }
}

/**
 * This function reads the history of the leases and samples up to `until` from a store file, and the stored memory
 * reserve (h296). It opens the file read-only, so `headroom report pool` replays the history with no daemon. The reserve
 * is `null` when the store has no valid setting.
 */
export function readPoolHistory(path: string, until: number, options: PoolLeasesOptions = {}): { readonly history: PoolHistory; readonly reserveMb: number | null } {
  const db = openDatabase(path, { readOnly: true, busyTimeoutMs: 2000 });
  try {
    const row = db.prepare("SELECT value FROM settings WHERE name = 'memoryReserveMb'").get();
    const stored = row === undefined ? Number.NaN : Number(row["value"]);
    return { history: poolHistory(db, 0, until, options), reserveMb: Number.isFinite(stored) && stored >= 0 ? stored : null };
  } finally {
    db.close();
  }
}

/**
 * This function reads the git starts of the hours in a window from a store file, the most starts first. It opens the
 * file read-only. It gives `null` for a store with no such table, from before the trace read the command lines.
 */
export function readGitStarts(path: string, from: number, to: number): GitCounts | null {
  const db = openDatabase(path, { readOnly: true, busyTimeoutMs: 2000 });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'git_starts'").get() === undefined) return null;
    // The counts are in whole hours, so the hour that holds `from` is in the window.
    const first = Math.floor(from / GIT_HOUR_MS) * GIT_HOUR_MS;
    const time = db.prepare("SELECT sum(ms) AS ms FROM git_hours WHERE hour >= ? AND hour < ?").get(first, to);
    const rows = db
      .prepare("SELECT hour, owner, caller, nested, command, starts FROM git_starts WHERE hour >= ? AND hour < ? ORDER BY starts DESC, hour, owner, caller, command")
      .all(first, to)
      .map((row) => ({ hour: Number(row["hour"]), owner: String(row["owner"]), caller: String(row["caller"]), nested: Number(row["nested"]) === 1, command: String(row["command"]), starts: Number(row["starts"]) }));
    return { minutes: Number(time?.["ms"] ?? 0) / 60_000, rows };
  } finally {
    db.close();
  }
}

/**
 * This function reads the records of the start cap up to `until` from a store file, for the replay of the cap
 * (`cap-replay.ts`). It opens the file read-only, so `headroom report cap` needs no daemon.
 */
export function readCapHistory(path: string, until: number): CapHistory {
  const db = openDatabase(path, { readOnly: true, busyTimeoutMs: 2000 });
  try {
    const number = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
    const settings = new Map(db.prepare("SELECT name, value FROM settings").all().map((row) => [String(row["name"]), String(row["value"])]));
    const leases = db
      .prepare(
        `SELECT id, job, holder, requested_at, granted_at, ended_at, processes, peak_starts_per_min, spawn, start_budget FROM leases
         WHERE requested_at < ? AND granted_at IS NOT NULL AND ended_at IS NOT NULL ORDER BY requested_at, id`,
      )
      .all(until)
      .map((row) => ({
        id: String(row["id"]),
        job: String(row["job"]),
        holder: String(row["holder"]),
        requestedAt: Number(row["requested_at"]),
        grantedAt: Number(row["granted_at"]),
        endedAt: Number(row["ended_at"]),
        processes: number(row["processes"]),
        peakStartsPerMin: number(row["peak_starts_per_min"]),
        spawn: row["spawn"] === null || row["spawn"] === undefined ? null : (JSON.parse(String(row["spawn"])) as SpawnClass),
        ...(row["start_budget"] === null || row["start_budget"] === undefined ? {} : { startBudget: Number(row["start_budget"]) }),
      }));
    const pools = db
      .prepare("SELECT at, kernel_paged_mb, kernel_nonpaged_mb FROM memory WHERE at < ? ORDER BY at")
      .all(until)
      .map((row) => ({ at: Number(row["at"]), pagedMb: Number(row["kernel_paged_mb"]), nonpagedMb: Number(row["kernel_nonpaged_mb"]) }));
    const ratesOf = (id: string): RatePoint[] =>
      db
        .prepare("SELECT at, used FROM resource_samples WHERE id = ? AND at < ? ORDER BY at")
        .all(id, until)
        .map((row): RatePoint => [Number(row["at"]), number(row["used"])]);
    const rates = ratesOf("procs");
    const recentRates = ratesOf(RECENT_STARTS_SAMPLE);
    const hasHolds = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'start_cap_holds'").get() !== undefined;
    const holds = hasHolds ? db.prepare(`SELECT * FROM start_cap_holds WHERE since < ? ORDER BY ${CAP_HOLD_ORDER}`).all(until).map(capHold) : [];
    return { leases, pools, rates, recentRates, holds, cap: startCapOf(settings.get("startCap")), rateRule: startRateRuleOf(settings.get("startRateRule")), rateRuleSince: number(settings.get("startRateRuleAt")), levelMb: autoDrainOf(settings.get("autoDrainMb")), heavyLimit: spawnLimitOf(settings.get("spawnHeavy")) };
  } finally {
    db.close();
  }
}

/** This function reads the slots of a kept record of the measured use (h289). A text that is not a list of slots gives no slots. */
function slotsOf(text: unknown): PeakRecord["slots"] {
  try {
    const value: unknown = JSON.parse(String(text));
    if (!Array.isArray(value)) return [];
    return value.flatMap((slot: unknown) => {
      if (typeof slot !== "object" || slot === null) return [];
      const { start, peak } = slot as Record<string, unknown>;
      return typeof start === "number" && typeof peak === "number" ? [{ start, peak }] : [];
    });
  } catch {
    return [];
  }
}
