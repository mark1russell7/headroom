import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { random } from "@mark1russell7/rigor-generators";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  dailyByHolder,
  dailyByProgram,
  dailyStarts,
  filetimeMs,
  lastStartBefore,
  msFiletime,
  openStartLog,
  programStarts,
  parentsOf,
  rankStarters,
  slowStepCause,
  slowStepsBetween,
  START_LOG_DAILY_KEEP_DAYS,
  START_LOG_EXIT_SPAN_MS,
  START_LOG_KEEP_MS,
  START_LOG_OWNER_WAIT_MS,
  START_LOG_SPREAD_EVERY_MS,
  startLogSpan,
  startLogSpreads,
  StartLogWriter,
  startsBetween,
  startsOfPid,
  type ExitRow,
  type SlowStep,
  type SlowStepContext,
  type StartOwner,
  type StartRow,
} from "./start-log.ts";

const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 10, 17, 7, 0, 0);

/** A start row: the creation time is 50 ms before the message. */
function row(at: number, pid: number, ppid: number | null, image: string | null, command: string | null, extra: Partial<StartRow> = {}): StartRow {
  return { at, key: 1, pid, ppid, created: msFiletime(at - 50), image, command, parentCommand: null, reuseMs: null, ...extra };
}
const ended = (at: number, pid: number, exitCode: number | null, created: bigint | null = null): ExitRow => ({ at, key: 1, pid, exitCode, created });

let folder = "";
let path = "";
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "headroom-start-log-"));
  path = join(folder, "starts.db");
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("the FILETIME of a creation (H193)", () => {
  it("keeps all the digits of a FILETIME, and converts it to Unix ms and back", () => {
    const filetime = 134_392_866_164_130_000n;
    expect(filetime > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(msFiletime(filetimeMs(filetime))).toBe(filetime);
    expect(new Date(filetimeMs(filetime)).toISOString()).toBe("2026-11-16T07:10:16.413Z");
  });
});

describe("StartLogWriter (H193)", () => {
  it("writes with synchronous FULL in WAL mode, and keeps each text once", () => {
    let now = T0;
    const writer = new StartLogWriter(path, { now: () => now });
    const node = "C:\\Program Files\\nodejs\\node.exe";
    writer.write([row(T0, 31368, 15400, node, "node hook.mjs"), row(T0 + 10, 31370, 15400, node, "node hook.mjs")], [ended(T0 + 400, 31368, 0)]);
    now += 120;
    writer.write([row(T0 + 500, 31372, 15400, node, null)], []);
    writer.write([], []);
    const stats = writer.stats();
    writer.close();
    expect(stats).toMatchObject({ path, starts: 3, withCommand: 2, withCreated: 3, exits: 1, commits: 2, failure: null });
    // The row of T0 was created at T0 - 50 and written at T0: 50 ms. The row of T0 + 500 was created at T0 + 450, written at T0 + 120.
    expect(stats.slowestLagMs).toBe(50);
    const db = new DatabaseSync(path);
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.prepare("SELECT count(*) AS n FROM texts").get()).toEqual({ n: 2 });
    db.close();
  });

  it("gives each start its exit, the exact creation time and the texts", () => {
    const writer = new StartLogWriter(path, { now: () => T0 });
    writer.write([row(T0, 31368, 15400, "C:\\nodejs\\node.exe", "node a.js", { parentCommand: "bash -c 'node a.js'", reuseMs: 812 })], []);
    writer.write([row(T0 + 5 * S, 31368, 15400, "C:\\nodejs\\node.exe", "node b.js")], [ended(T0 + 2 * S, 31368, 0xc000_0142)]);
    writer.close();
    const db = openStartLog(path);
    const starts = startsOfPid(db, 31368);
    db.close();
    expect(starts).toHaveLength(2);
    expect(starts[0]).toMatchObject({ command: "node b.js", exit: null, reuseMs: null });
    expect(starts[1]).toMatchObject({
      at: T0,
      pid: 31368,
      ppid: 15400,
      created: msFiletime(T0 - 50).toString(),
      createdAt: T0 - 50,
      image: "C:\\nodejs\\node.exe",
      command: "node a.js",
      parentCommand: "bash -c 'node a.js'",
      reuseMs: 812,
      exit: { at: T0 + 2 * S, exitCode: 0xc000_0142 },
    });
  });

  it("joins an exit to its start by the pid and the creation time, also when a new process gets the pid in the same ms", () => {
    const writer = new StartLogWriter(path, { now: () => T0 });
    const old = row(T0, 20, 1, "C:\\old.exe", "old");
    // The new process got the pid 20 in the ms of the exit of the old one, so both messages have the same time.
    const next = row(T0 + S, 20, 1, "C:\\new.exe", "new", { created: msFiletime(T0 + S), reuseMs: 0 });
    writer.write([old], []);
    writer.write([next], [ended(T0 + S, 20, 0, old.created)]);
    writer.close();
    const db = openStartLog(path);
    const [newer, older] = startsOfPid(db, 20);
    db.close();
    expect(newer).toMatchObject({ command: "new", reuseMs: 0, exit: null });
    expect(older).toMatchObject({ command: "old", exit: { at: T0 + S, exitCode: 0 } });
  });

  it("prunes the rows older than 24 hours before the newest row, and the texts that no kept row names", () => {
    let now = T0;
    const writer = new StartLogWriter(path, { now: () => now });
    for (let hour = 0; hour < 30; hour++) {
      now = T0 + hour * HOUR;
      writer.write([row(now, 100 + hour, 1, `C:\\tools\\once-${hour}.exe`, "x"), row(now, 200 + hour, 1, "C:\\tools\\each.exe", "y")], [ended(now, 100 + hour, 0)]);
    }
    expect(writer.prune()).toEqual({ starts: 10, exits: 5, texts: 4 });
    // A second prune with the same newest row deletes nothing.
    expect(writer.prune()).toEqual({ starts: 0, exits: 0, texts: 0 });
    writer.close();
    const db = openStartLog(path);
    const span = startLogSpan(db);
    // The newest row is at hour 29, so the kept rows start at hour 5. The texts keep one more hour: once-4 stays.
    expect(span).toEqual({ from: T0 + 5 * HOUR, to: T0 + 29 * HOUR, starts: 50, exits: 25 });
    expect(span.to! - span.from!).toBeLessThanOrEqual(START_LOG_KEEP_MS);
    expect(startsOfPid(db, 104)).toEqual([]);
    expect(startsOfPid(db, 105)[0]).toMatchObject({ image: "C:\\tools\\once-5.exe", exit: { at: T0 + 5 * HOUR, exitCode: 0 } });
    expect((db.prepare("SELECT count(*) AS n FROM texts").get() as { n: number }).n).toBe(29);
    db.close();
  });

  it("prunes in parts with commits between them, and ends with the same rows, texts and day counts as one prune", () => {
    const fill = (file: string): { readonly writer: StartLogWriter; readonly next: () => void } => {
      let now = T0;
      let hour = 0;
      const writer = new StartLogWriter(file, { now: () => now });
      const next = (): void => {
        now = T0 + hour * HOUR;
        writer.write([row(now, 100 + hour, 1, `C:\\tools\\once-${hour}.exe`, "x"), row(now, 200 + hour, 1, "C:\\tools\\each.exe", "y")], [ended(now, 100 + hour, 0)]);
        hour++;
      };
      for (let count = 0; count < 40; count++) next();
      return { writer, next };
    };
    const content = (file: string): unknown[] => {
      const db = new DatabaseSync(file);
      try {
        return [
          db.prepare("SELECT s.at, s.pid, i.text AS image, c.text AS command FROM starts s LEFT JOIN texts i ON i.id = s.image LEFT JOIN texts c ON c.id = s.command ORDER BY s.rowid").all(),
          db.prepare("SELECT at, pid FROM exits ORDER BY rowid").all(),
          db.prepare("SELECT text FROM texts ORDER BY text").all(),
          db.prepare("SELECT * FROM daily_starts ORDER BY day, image").all(),
        ];
      } finally {
        db.close();
      }
    };
    const whole = fill(path);
    expect(whole.writer.pruneLeft).toBe(false);
    whole.writer.prune();
    expect(whole.writer.pruneLeft).toBe(false);
    whole.next();
    whole.writer.prune();
    whole.writer.close();

    const other = join(folder, "parts.db");
    const parts = fill(other);
    let calls = 0;
    do {
      const deleted = parts.writer.prune(3);
      // The new rows make 2 rows old, so one part has 4 rows. It examines 8 texts for each row.
      expect(deleted.starts).toBeLessThanOrEqual(calls === 2 ? 4 : 3);
      expect(deleted.exits).toBeLessThanOrEqual(3);
      expect(deleted.texts).toBeLessThanOrEqual(24);
      // A new row comes between two parts, and it uses a known text.
      if (++calls === 2) parts.next();
    } while (parts.writer.pruneLeft && calls < 100);
    expect(calls).toBeGreaterThan(10);
    expect(calls).toBeLessThan(100);
    parts.writer.prune();
    parts.writer.close();
    expect(content(other)).toEqual(content(path));
    // Each kept row has its texts.
    expect(JSON.stringify(content(other)[0])).not.toContain('"image":null');
  });

  it("deletes the old rows and texts faster than the trace adds them, also when a part has fewer rows than come between two parts", () => {
    let now = T0;
    const writer = new StartLogWriter(path, { now: () => now });
    // Ten starts an hour, each with a text of its own, and one part of 3 rows an hour.
    const oldest: number[] = [];
    const texts: number[] = [];
    const db = new DatabaseSync(path);
    for (let hour = 0; hour < 120; hour++) {
      now = T0 + hour * HOUR;
      writer.write(Array.from({ length: 10 }, (_, each) => row(now, 100 + each, 1, `C:\\tools\\once-${hour}-${each}.exe`, null)), []);
      writer.prune(3);
      oldest.push((now - (db.prepare("SELECT min(at) AS at FROM starts").get() as { at: number }).at) / HOUR);
      texts.push((db.prepare("SELECT count(*) AS n FROM texts").get() as { n: number }).n);
    }
    db.close();
    writer.close();
    // The log keeps 24 hours. With parts of 3 rows only, the oldest row is from approximately 90 hours before the end.
    expect(Math.max(...oldest)).toBeLessThanOrEqual(26);
    expect(Math.max(...texts)).toBeLessThanOrEqual(10 * 30);
  });

  it("keeps a part of the prune short after a sleep of the computer", () => {
    let now = T0;
    const writer = new StartLogWriter(path, { now: () => now });
    const starts = (count: number): void => writer.write(Array.from({ length: count }, (_, each) => row(now, 100 + each, 1, "C:\\a.exe", null)), []);
    starts(10);
    now = T0 + 12 * HOUR;
    starts(200);
    now = T0 + 25 * HOUR;
    starts(1);
    expect(writer.prune(3).starts).toBe(3);
    // The next row comes 20 hours later, and it makes the 200 rows old at once.
    now = T0 + 45 * HOUR;
    starts(1);
    expect(writer.prune(3).starts).toBe(24);
    writer.close();
  });

  it("finds a text again after a new writer opens the file", () => {
    const first = new StartLogWriter(path, { now: () => T0 });
    first.write([row(T0, 1, null, "C:\\a.exe", "a")], []);
    first.close();
    const second = new StartLogWriter(path, { now: () => T0 + S });
    second.write([row(T0 + S, 2, null, "C:\\a.exe", "a")], []);
    second.close();
    const db = new DatabaseSync(path);
    expect(db.prepare("SELECT count(*) AS n FROM texts").get()).toEqual({ n: 2 });
    db.close();
  });
});

describe("the slow steps of the writer (H199)", () => {
  /** A monotonic clock that moves `step` ms at each read. So a copy takes `step` ms, and each of the three parts of a write takes `step` ms. */
  function clock(): { monotonic: () => number; step: number } {
    const state = { at: 0, step: 1, monotonic: () => (state.at += state.step) };
    return state;
  }
  const read = (): ReturnType<typeof slowStepsBetween> => {
    const db = openStartLog(path);
    try {
      return slowStepsBetween(db, 0, Number.MAX_SAFE_INTEGER);
    } finally {
      db.close();
    }
  };

  it("writes a commit with a slow lag in the next transaction, with the parts of its lag", () => {
    let now = T0;
    const time = clock();
    const writer = new StartLogWriter(path, { now: () => now, monotonic: time.monotonic });
    writer.write([row(T0, 1, null, "C:\\fast.exe", "fast")], []);
    expect(writer.stats().slowSteps).toBe(0);
    // The message came at T0, 50 ms after the creation. The commit begins 2 s later: the rows waited in the queue.
    now = T0 + 2 * S;
    writer.write([row(T0, 2, null, "C:\\late.exe", "late"), row(T0 + S, 3, null, "C:\\fast.exe", "fast")], [ended(T0 + S, 1, 0)]);
    expect(writer.stats().slowSteps).toBe(1);
    expect(read()).toEqual([]);
    writer.write([row(now, 4, null, "C:\\fast.exe", "fast")], []);
    expect(read()).toEqual([
      { at: T0 + 2 * S, kind: "commit", ms: 3, starts: 2, exits: 1, texts: 2, frames: null, checkpointed: null, lagMs: 2050, messageLagMs: 50, queuedMs: 2000, causeKind: "queued", causeMs: 2000 },
    ]);
    writer.close();
  });

  it("writes a slow commit when the writer closes, and counts it", () => {
    const time = clock();
    const writer = new StartLogWriter(path, { now: () => T0, monotonic: time.monotonic });
    time.step = 200;
    writer.write([row(T0, 1, null, "C:\\a.exe", "a")], []);
    const stats = writer.stats();
    writer.close();
    expect(stats).toMatchObject({ slowSteps: 1, slowestWriteMs: 600 });
    expect(read()).toMatchObject([{ kind: "commit", ms: 600, starts: 1, exits: 0, lagMs: 50, messageLagMs: 50, queuedMs: 0, causeMs: 200 }]);
  });

  it("gives each commit above 500 ms the part that was slow: the lock, the rows or the sync", () => {
    // The clock gives the time of the start, of the lock, of the last row and of the end.
    const times = [[0, 700, 710, 720], [0, 5, 640, 660], [0, 5, 10, 900]] as const;
    const reads = times.flat();
    const writer = new StartLogWriter(path, { now: () => T0, monotonic: () => reads.shift() ?? 0 });
    for (const [index] of times.entries()) writer.write([row(T0, index + 1, null, "C:\\a.exe", "a")], []);
    writer.close();
    expect(read().map(({ ms, causeKind, causeMs }) => [ms, causeKind, causeMs])).toEqual([
      [720, "commit-lock", 700],
      [660, "commit-rows", 635],
      [900, "commit-sync", 890],
    ]);
  });

  it("names the copy or the prune that a row waited behind, not a late message", () => {
    let now = T0;
    let cost = 0;
    const time = clock();
    // The wall clock moves during a step: the second read of the clock in a copy or a prune is after its work.
    const writer = new StartLogWriter(path, {
      now: () => {
        const at = now;
        now += cost;
        return at;
      },
      monotonic: time.monotonic,
    });
    writer.write([row(T0, 1, null, "C:\\a.exe", "a")], []);
    for (const step of ["checkpoint", "prune"] as const) {
      const begin = now;
      cost = 700;
      writer[step]();
      cost = 0;
      now = begin + 700;
      // The process started 10 ms after the start of the step. Its message waited in the port until the end of the step.
      writer.write([row(now, 2, null, "C:\\a.exe", "a", { created: msFiletime(begin + 10) })], []);
      now += S;
    }
    writer.close();
    expect(read().map(({ kind, causeKind, causeMs, messageLagMs }) => [kind, causeKind, causeMs, messageLagMs])).toEqual([
      ["commit", "behind-checkpoint", 690, 690],
      ["commit", "behind-prune", 690, 690],
    ]);
  });

  it("reads the slow steps of a file with no cause, and of a file with a cause of a newer version", () => {
    const writer = new StartLogWriter(path, { now: () => T0 });
    writer.close();
    const db = new DatabaseSync(path);
    db.exec("INSERT INTO slow_steps (at, kind, ms, queued_ms, cause, cause_ms) VALUES (1, 'commit', 5, 900, 'a-new-cause', 900)");
    const [newer] = slowStepsBetween(db, 0, Number.MAX_SAFE_INTEGER);
    expect(newer).toMatchObject({ causeKind: null });
    db.exec("ALTER TABLE slow_steps DROP COLUMN cause; ALTER TABLE slow_steps DROP COLUMN cause_ms");
    const [older] = slowStepsBetween(db, 0, Number.MAX_SAFE_INTEGER);
    db.close();
    expect(older).toMatchObject({ causeKind: null, causeMs: null, queuedMs: 900 });
    for (const step of [newer, older]) expect(step && slowStepCause(step).kind).toBe("queued");
  });

  it("copies the WAL into the file only when a commit came since the last copy, and writes a slow copy", () => {
    const time = clock();
    const writer = new StartLogWriter(path, { now: () => T0, monotonic: time.monotonic });
    expect(writer.checkpoint()).toBeNull();
    writer.write([row(T0, 1, null, "C:\\a.exe", "a")], []);
    const copy = writer.checkpoint();
    expect(copy?.frames).toBeGreaterThan(0);
    expect(copy?.checkpointed).toBe(copy?.frames);
    expect(writer.checkpoint()).toBeNull();
    writer.write([row(T0, 2, null, "C:\\a.exe", "a")], []);
    time.step = 700;
    const slow = writer.checkpoint();
    const stats = writer.stats();
    writer.close();
    expect(stats).toMatchObject({ checkpoints: 2, slowestCheckpointMs: 700, slowSteps: 1 });
    expect(read()).toEqual([
      { at: T0, kind: "checkpoint", ms: 700, starts: null, exits: null, texts: null, frames: slow?.frames, checkpointed: slow?.checkpointed, lagMs: null, messageLagMs: null, queuedMs: null, causeKind: "checkpoint", causeMs: 700 },
    ]);
  });

  it("prunes the slow steps with the rows", () => {
    let now = T0;
    const time = clock();
    const writer = new StartLogWriter(path, { now: () => now, monotonic: time.monotonic });
    time.step = 600;
    writer.write([row(T0, 1, null, "C:\\a.exe", "a")], []);
    time.step = 1;
    for (let hour = 1; hour < 30; hour++) {
      now = T0 + hour * HOUR;
      writer.write([row(now, 100 + hour, 1, "C:\\a.exe", "a")], []);
    }
    expect(read()).toHaveLength(1);
    writer.prune();
    writer.close();
    expect(read()).toEqual([]);
  });

  it("gives no slow step for a file of an older version", () => {
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE starts (at INTEGER NOT NULL)");
    expect(slowStepsBetween(db, 0, Number.MAX_SAFE_INTEGER)).toEqual([]);
    expect(startLogSpreads(db, 0, Number.MAX_SAFE_INTEGER)).toEqual({ from: null, to: null, coveredMs: 0, lag: null, write: null });
    db.close();
  });

  it("refuses a file of a newer version, and does not hold the file open", () => {
    const newer = new DatabaseSync(path);
    newer.exec("PRAGMA user_version = 99");
    newer.close();
    expect(() => new StartLogWriter(path, { now: () => T0 })).toThrow(/schema version 99/);
    // On Windows, a folder with a file that a process holds open cannot be removed.
    expect(() => rmSync(folder, { recursive: true, force: true })).not.toThrow();
  });
});

describe("the spreads of the lag and of the commits (H199)", () => {
  const spreads = (from = 0, to = Number.MAX_SAFE_INTEGER): ReturnType<typeof startLogSpreads> => {
    const db = openStartLog(path);
    try {
      return startLogSpreads(db, from, to);
    } finally {
      db.close();
    }
  };
  /** A start row whose process was created `lag` ms before `end`, the time of the commit. */
  const lagged = (end: number, pid: number, lag: number): StartRow => ({ ...row(end, pid, null, "C:\\a.exe", "a"), created: msFiletime(end - lag) });

  it("gives the p50, the p99 and the longest of the lag and of the commit time since the start of the writer", () => {
    const time = { at: 0, step: 2 };
    const writer = new StartLogWriter(path, { now: () => T0, monotonic: () => (time.at += time.step) });
    expect(writer.stats()).toMatchObject({ lagSpread: null, writeSpread: null });
    // 100 starts with a lag of 1 to 100 ms, in 10 commits. Each commit has three parts of 2 ms: the lock, the rows and the sync.
    for (let batch = 0; batch < 10; batch++) {
      writer.write(Array.from({ length: 10 }, (_, i) => lagged(T0, batch * 10 + i + 1, batch * 10 + i + 1)), []);
    }
    const stats = writer.stats();
    writer.close();
    expect(stats.lagSpread?.count).toBe(100);
    expect(stats.lagSpread?.max).toBe(100);
    expect(Math.abs((stats.lagSpread?.p50 ?? 0) - 50)).toBeLessThanOrEqual(0.5);
    expect(Math.abs((stats.lagSpread?.p99 ?? 0) - 99)).toBeLessThanOrEqual(1);
    expect(stats.writeSpread).toEqual({ count: 10, p50: 6, p99: 6, max: 6 });
  });

  it("does not count an adoption or a row with no creation time in the lag", () => {
    const writer = new StartLogWriter(path, { now: () => T0 });
    writer.write([lagged(T0, 1, 30), lagged(T0, 2, 5 * S), { ...row(T0, 3, null, "C:\\a.exe", "a"), created: null }], []);
    const stats = writer.stats();
    writer.close();
    expect(stats.lagSpread).toEqual({ count: 1, p50: 30, p99: 30, max: 30 });
  });

  it("writes the histograms of each 10 minutes, and the last ones when the writer closes", () => {
    let now = T0;
    const writer = new StartLogWriter(path, { now: () => now });
    writer.write([lagged(now, 1, 40)], []);
    now = T0 + 5 * MIN;
    writer.write([lagged(now, 2, 60)], []);
    expect(spreads().lag).toBeNull();
    // The first commit after 10 minutes writes the rows of the first 10 minutes. Its own rows go to the next time.
    now = T0 + START_LOG_SPREAD_EVERY_MS;
    writer.write([lagged(now, 3, 900)], []);
    const first = spreads();
    expect(first).toMatchObject({ from: T0, to: T0 + START_LOG_SPREAD_EVERY_MS, lag: { count: 2, max: 60 }, write: { count: 2 } });
    now = T0 + START_LOG_SPREAD_EVERY_MS + MIN;
    writer.close();
    expect(spreads()).toMatchObject({ from: T0, to: now, lag: { count: 3, max: 900 }, write: { count: 3 } });
    // A span that starts after the first rows gives only the last ones.
    expect(spreads(T0 + START_LOG_SPREAD_EVERY_MS + 1).lag).toMatchObject({ count: 1, max: 900 });
  });

  it("merges the histograms of two writers: a restart of the daemon keeps the spread of the span", () => {
    const first = new StartLogWriter(path, { now: () => T0 });
    first.write(Array.from({ length: 50 }, (_, i) => lagged(T0, i + 1, 10)), []);
    first.close();
    const second = new StartLogWriter(path, { now: () => T0 + HOUR });
    second.write(Array.from({ length: 50 }, (_, i) => lagged(T0 + HOUR, 100 + i, 1000)), []);
    second.close();
    const both = spreads();
    expect(both.lag?.count).toBe(100);
    expect(both.lag?.max).toBe(1000);
    expect(Math.abs((both.lag?.p50 ?? 0) - 10)).toBeLessThanOrEqual(0.2);
    expect(Math.abs((both.lag?.p99 ?? 0) - 1000)).toBeLessThanOrEqual(10);
  });

  it("skips a row of another shape, and prunes the rows with the starts", () => {
    let now = T0;
    const writer = new StartLogWriter(path, { now: () => now });
    writer.write([lagged(now, 1, 20)], []);
    for (let hour = 1; hour < 30; hour++) {
      now = T0 + hour * HOUR;
      writer.write([lagged(now, 100 + hour, 20)], []);
    }
    writer.prune();
    writer.close();
    const db = new DatabaseSync(path);
    const oldest = db.prepare("SELECT min(at) AS at FROM spreads").get() as { at: number };
    db.prepare("INSERT INTO spreads (at, since, kind, n, p50, p99, max, histogram) VALUES (?, ?, 'lag', 1, 1, 1, 1, ?)").run(now + 1, now, "{\"n\":1}");
    db.close();
    expect(oldest.at).toBe(now - START_LOG_KEEP_MS);
    // The rows of the last hour: the commits at 27 h and at 28 h, and the last commit at the close.
    expect(spreads(now - HOUR).lag).toMatchObject({ count: 3, max: 20 });
  });
});

describe("the cause of a slow step (H199)", () => {
  const commit = (parts: Partial<SlowStep>): SlowStep => ({
    at: T0, kind: "commit", ms: 3, starts: 4, exits: 2, texts: 1, frames: null, checkpointed: null, lagMs: 2327, messageLagMs: 60, queuedMs: 200, causeKind: null, causeMs: null, ...parts,
  });
  const context: SlowStepContext = { memoryFreeMb: 1536, commitFreeMb: 10_610, coresUsed: 15.42, cores: 16, tracedPerMinute: 2395.8 };

  it("names the largest part of the lag of a commit, with the state of the system", () => {
    expect(slowStepCause(commit({ ms: 1564, lagMs: 1700 }), context)).toEqual({
      kind: "slow-commit",
      text: "The commit itself was slow: 1,564 ms of the lag of 1,700 ms, for 4 starts, 2 exits and 1 new texts. In that minute: 1.5 GB of memory free, 10.4 GB of commit free, 15.4 of 16 cores in use, 2,396 traced starts a minute.",
    });
    expect(slowStepCause(commit({ messageLagMs: 2100 }))).toEqual({ kind: "late-message", text: "The message of the job came late: 2,100 ms of the lag of 2,327 ms passed before the reader got it." });
    expect(slowStepCause(commit({ queuedMs: 1900 })).kind).toBe("queued");
    expect(slowStepCause(commit({ queuedMs: 1900 })).text).toBe("The rows waited in the reader: 1,900 ms of the lag of 2,327 ms passed before the commit started.");
  });

  it("gives the text of the cause that the writer found", () => {
    const text = (parts: Partial<SlowStep>): string => slowStepCause(commit(parts)).text;
    expect(text({ ms: 720, causeKind: "commit-lock", causeMs: 700 })).toBe("The commit waited for the write lock of the file: 700 ms of the commit of 720 ms, for 4 starts, 2 exits and 1 new texts.");
    expect(text({ ms: 660, causeKind: "commit-rows", causeMs: 635 })).toBe("The write of the rows was slow: 635 ms of the commit of 660 ms, for 4 starts, 2 exits and 1 new texts.");
    expect(text({ ms: 900, causeKind: "commit-sync", causeMs: 890 })).toBe("The sync to the disk was slow: 890 ms of the commit of 900 ms, for 4 starts, 2 exits and 1 new texts.");
    // The parts of the lag alone name the late message here. The cause of the writer comes first.
    expect(slowStepCause(commit({ messageLagMs: 1900, causeKind: "behind-prune", causeMs: 1800 }))).toEqual({ kind: "behind-prune", text: "The rows waited behind a prune: 1,800 ms of the lag of 2,327 ms passed in it." });
    expect(text({ causeKind: "behind-checkpoint", causeMs: 1800 })).toContain("behind a copy of the WAL");
    expect(text({ causeKind: "behind-commit", causeMs: 1800 })).toContain("behind an earlier commit");
  });

  it("names a slow copy of the WAL and a slow prune, and leaves out a sample that is not there", () => {
    const step = (kind: SlowStep["kind"]): SlowStep => ({ ...commit({}), kind, ms: 812, starts: 900, exits: 880, texts: 12, frames: 1440, lagMs: null, messageLagMs: null, queuedMs: null });
    expect(slowStepCause(step("checkpoint"), { ...context, commitFreeMb: null, coresUsed: null, tracedPerMinute: null })).toEqual({
      kind: "checkpoint",
      text: "The copy of the WAL took 812 ms for 1,440 pages. In that minute: 1.5 GB of memory free.",
    });
    expect(slowStepCause(step("prune"))).toEqual({ kind: "prune", text: "The prune took 812 ms for 1,780 rows and 12 texts." });
  });
});

describe("the reads of the start log (H193)", () => {
  it("gives the parents, the nearest first, and stops at an older process with the pid of a parent", () => {
    const writer = new StartLogWriter(path, { now: () => T0 });
    writer.write(
      [
        row(T0, 10, 1, "C:\\claude.exe", "claude"),
        // An older holder of pid 20 that ended before the bash of pid 20 started.
        row(T0 + S, 20, 10, "C:\\old.exe", "old"),
      ],
      [ended(T0 + 2 * S, 20, 0)],
    );
    writer.write([row(T0 + 3 * S, 20, 10, "C:\\bash.exe", "bash -c x"), row(T0 + 4 * S, 30, 20, "C:\\node.exe", "node x")], []);
    writer.write([row(T0 + 5 * S, 40, 99, "C:\\git.exe", "git status")], [ended(T0 + 6 * S, 40, 0)]);
    writer.write([row(T0 + 7 * S, 99, 1, "C:\\late.exe", "late")], []);
    writer.close();
    const db = openStartLog(path);
    const [node] = startsOfPid(db, 30);
    expect(parentsOf(db, node!).map((parent) => parent.command)).toEqual(["bash -c x", "claude"]);
    // The process 99 of the log started after the process 40, so it is not its parent.
    const [git] = startsOfPid(db, 40);
    expect(parentsOf(db, git!)).toEqual([]);
    expect(startsBetween(db, T0 + 3 * S, T0 + 5 * S).map((start) => start.pid)).toEqual([20, 30, 40]);
    db.close();
  });

  it("ranks the starters by program and by the command line of the parent, with the pid reuse", () => {
    const writer = new StartLogWriter(path, { now: () => T0 });
    const rows: StartRow[] = [];
    for (let index = 0; index < 60; index++) {
      const at = T0 + index * S;
      rows.push(row(at, 1000 + index, 77, "C:\\git.exe", `git status ${index}`, { parentCommand: "bash -c 'git status'", reuseMs: index < 6 ? 400 : index < 15 ? 30 * S : null }));
      if (index % 3 === 0) rows.push(row(at, 5000 + index, 88, "C:\\gh.exe", "gh pr list", { parentCommand: "node watcher.mjs" }));
    }
    // An old row, before the last hour.
    writer.write([row(T0 - 2 * HOUR, 9, 1, "C:\\old.exe", "old")], []);
    writer.write(rows, []);
    writer.close();
    const db = openStartLog(path);
    const ranking = rankStarters(db, HOUR, 20);
    const day = rankStarters(db, 24 * HOUR, 20);
    db.close();
    expect(ranking).toMatchObject({ from: T0 + 59 * S - HOUR, to: T0 + 59 * S, starts: 80, reusedUnder1s: 6, reusedUnder60s: 15 });
    expect(ranking?.images).toEqual([
      { text: "C:\\git.exe", starts: 60, perMinute: 1 },
      { text: "C:\\gh.exe", starts: 20, perMinute: 0.3 },
    ]);
    expect(ranking?.parents.map((each) => [each.text, each.starts])).toEqual([
      ["bash -c 'git status'", 60],
      ["node watcher.mjs", 20],
    ]);
    expect(day?.starts).toBe(81);
    expect(day?.images.at(-1)).toMatchObject({ text: "C:\\old.exe", starts: 1 });
  });

  it("ranks the pairs of a program and its parent, and names the callers of each known wasteful pair", () => {
    const writer = new StartLogWriter(path, { now: () => T0 });
    const gh = "C:\\Program Files\\GitHub CLI\\gh.exe";
    const tzutil = "C:\\Windows\\System32\\tzutil.exe";
    // A gh from 5 minutes before the hour: its tzutil child in the hour counts.
    writer.write([row(T0 - HOUR - 5 * MIN, 50, 7, gh, "gh api x", { parentCommand: "bash -c 'gh api x'" })], []);
    writer.write([row(T0, 10, 7, "C:\\bash.exe", "bash -c 'gh pr view 3'"), row(T0 + S, 20, 10, gh, "gh pr view 3", { parentCommand: "bash -c 'gh pr view 3'" })], []);
    writer.write([row(T0 + 2 * S, 21, 20, tzutil, "tzutil /g"), row(T0 + 2 * S, 22, 20, tzutil, "tzutil /g"), row(T0 + 3 * S, 51, 50, tzutil, "tzutil /g")], [ended(T0 + 4 * S, 20, 0)]);
    // A gh with TZ starts no tzutil. A child of a new process with the pid of the ended gh is no child of gh.
    writer.write([row(T0 + 5 * S, 30, 10, gh, "gh pr list", { parentCommand: "node sweep.mjs" }), row(T0 + 6 * S, 20, 10, "C:\\git.exe", "git status")], []);
    writer.write([row(T0 + 7 * S, 23, 20, "C:\\conhost.exe", "conhost")], []);
    writer.close();
    const db = openStartLog(path);
    const ranking = rankStarters(db, HOUR, 20);
    db.close();
    expect(ranking?.pairs.find((pair) => pair.child === "tzutil.exe")).toMatchObject({ parent: "gh.exe", starts: 3 });
    expect(ranking?.pairs.map((pair) => `${pair.child} under ${pair.parent}`)).toContain("conhost.exe under git.exe");
    expect(ranking?.waste).toEqual([
      expect.objectContaining({
        child: "tzutil.exe",
        parent: "gh.exe",
        starts: 3,
        events: 2,
        parentStarts: 2,
        callers: [
          { text: "bash -c 'gh pr view 3'", events: 1, starts: 2, perMinute: 0 },
          { text: "bash -c 'gh api x'", events: 1, starts: 1, perMinute: 0 },
        ],
      }),
    ]);
  });

  it("counts an adoption apart: no start, no lag and no place in the ranking", () => {
    let now = T0;
    const writer = new StartLogWriter(path, { now: () => now });
    // At the start of the daemon, the trace puts the live processes in jobs. This claude.exe ran for 2 hours.
    const adopted = row(T0, 10, 1, "C:\\claude.exe", "claude", { created: msFiletime(T0 - 2 * HOUR) });
    writer.write([adopted, row(T0, 12, 10, "C:\\git.exe", "git status")], []);
    // The engine put this process in a job 900 ms after its creation: it is a new process.
    now = T0 + S;
    writer.write([row(T0 + S, 11, 10, "C:\\bash.exe", "bash", { created: msFiletime(T0 + 100) })], []);
    const stats = writer.stats();
    writer.close();
    expect(stats).toMatchObject({ starts: 2, withCommand: 2, withCreated: 2, adopted: 1 });
    // git.exe: created at T0 - 50, on the disk at T0. bash.exe: created at T0 + 100, on the disk at T0 + 1000.
    expect(stats.slowestLagMs).toBe(900);
    const db = openStartLog(path);
    const ranking = rankStarters(db, HOUR);
    const [claude] = startsOfPid(db, 10);
    const [git] = startsOfPid(db, 12);
    db.close();
    expect(ranking).toMatchObject({ starts: 2, adopted: 1, reusedUnder60s: 0 });
    expect(ranking?.images.map((each) => each.text).sort()).toEqual(["C:\\bash.exe", "C:\\git.exe"]);
    expect(claude?.adopted).toBe(true);
    expect(git?.adopted).toBe(false);
  });

  it("gives no ranking for an empty log", () => {
    new StartLogWriter(path).close();
    const db = openStartLog(path);
    expect(rankStarters(db, HOUR)).toBeNull();
    expect(startLogSpan(db)).toEqual({ from: null, to: null, starts: 0, exits: 0 });
    db.close();
  });
});

describe("the search of the exits of a batch (H206)", () => {
  /**
   * A log of 40 minutes from a seed: 30 pids, so each pid gets new processes. Some exits come more than the span of the
   * batch after their start, some have no creation time, and some have the creation time of another process.
   */
  function randomLog(seed: string): void {
    const draw = random(seed);
    const starts: StartRow[] = [];
    const exits: ExitRow[] = [];
    let at = T0;
    while (at < T0 + 40 * MIN) {
      at += draw.int(1, 4000);
      const pid = draw.int(1, 30);
      const start = row(at, pid, draw.int(1, 30), "C:\\x.exe", `x ${pid}`, draw.chance(0.1) ? { created: null } : {});
      starts.push(start);
      if (draw.chance(0.15)) continue;
      const life = draw.chance(0.2) ? draw.int(START_LOG_EXIT_SPAN_MS, 3 * START_LOG_EXIT_SPAN_MS) : draw.int(0, 30 * S);
      const created = draw.chance(0.2) ? null : draw.chance(0.05) ? msFiletime(at + 7) : start.created;
      exits.push(ended(at + life, pid, draw.int(0, 2), created));
    }
    exits.sort((a, b) => a.at - b.at);
    // The writer gets the rows in the order of time, in batches of 20 seconds, as the reader thread writes them.
    const writer = new StartLogWriter(path, { now: () => T0 });
    for (let from = T0; from < T0 + 80 * MIN; from += 20 * S) {
      const inBatch = (each: { at: number }): boolean => each.at >= from && each.at < from + 20 * S;
      writer.write(starts.filter(inBatch), exits.filter(inBatch));
    }
    writer.close();
  }

  it.each([1, 6, 11, 16])("gives the exits of the search of one start, for the 5 seeds from %i", (first) => {
    for (let seed = first; seed < first + 5; seed++) {
      randomLog(`h206-${seed}`);
      const db = openStartLog(path);
      const draw = random(`h206-window-${seed}`);
      const from = T0 + draw.int(0, 30 * MIN);
      const batch = startsBetween(db, from, from + draw.int(0, 10 * MIN));
      expect(batch.length).toBeGreaterThan(0);
      // `startsOfPid` keeps the search of one start: the reference. One read for each pid.
      const reference = new Map<number, ReturnType<typeof startsOfPid>>();
      for (const start of batch) {
        const ofPid = reference.get(start.pid) ?? startsOfPid(db, start.pid, 10_000);
        reference.set(start.pid, ofPid);
        const one = ofPid.find((each) => each.at === start.at && each.created === start.created);
        expect(start.exit, `seed ${seed}, pid ${start.pid} at ${start.at - T0} ms`).toEqual(one?.exit);
      }
      db.close();
      rmSync(path, { force: true });
      rmSync(`${path}-wal`, { force: true });
      rmSync(`${path}-shm`, { force: true });
    }
    // 5 logs of 40 minutes: more than the default limit of 5 seconds on a busy computer. The 20 seeds are in 4 tests,
    // because one test of 20 logs went over 60 seconds on a Windows runner.
  }, 60_000);

  it("reads no row after `until`: an exit of the next boot is not the exit of an old process with its pid", () => {
    const writer = new StartLogWriter(path, { now: () => T0 });
    writer.write([row(T0, 7, 1, "C:\\old.exe", "old")], []);
    // The boot after a bugcheck: a new process 7, and an exit of pid 7 with no creation time.
    writer.write([row(T0 + 10 * MIN, 7, 1, "C:\\new.exe", "new", { created: msFiletime(T0 + 9 * MIN) })], [ended(T0 + 11 * MIN, 7, 0)]);
    writer.close();
    const db = openStartLog(path);
    expect(startsBetween(db, T0, T0, undefined, T0)).toMatchObject([{ command: "old", exit: null }]);
    // With no end, the next start of pid 7 comes before the exit, so the exit is not of the old process either.
    expect(startsBetween(db, T0, T0)).toMatchObject([{ command: "old", exit: null }]);
    db.close();
  });

  it("gives the newest start before a time with a binary search", () => {
    const writer = new StartLogWriter(path, { now: () => T0 });
    writer.write([row(T0, 1, null, null, null), row(T0 + S, 2, null, null, null)], []);
    writer.write([row(T0 + 5 * S, 3, null, null, null)], []);
    writer.close();
    const db = openStartLog(path);
    expect(lastStartBefore(db, T0)).toBeNull();
    expect(lastStartBefore(db, T0 + 1)).toBe(T0);
    expect(lastStartBefore(db, T0 + 5 * S)).toBe(T0 + S);
    expect(lastStartBefore(db, T0 + HOUR)).toBe(T0 + 5 * S);
    db.close();
  });
});

describe("the starts of each day", () => {
  const DAY = 24 * HOUR;
  const GIT = "C:\\Program Files\\Git\\cmd\\git.exe";
  const NODE = "C:\\Program Files\\nodejs\\node.exe";
  const BASH_CALL = '"C:\\Program Files\\Git\\bin\\bash.exe" -c "git status"';
  /** The rows of the table `daily_starts`, in the order of the key. */
  const table = (): { day: string; owner: string; image: string; starts: number }[] => {
    const db = openStartLog(path);
    try {
      return db.prepare("SELECT day, owner, image, starts FROM daily_starts ORDER BY day, owner, image").all() as { day: string; owner: string; image: string; starts: number }[];
    } finally {
      db.close();
    }
  };
  const daily = (days: number, now: number): ReturnType<typeof dailyByProgram> => {
    const db = openStartLog(path);
    try {
      return dailyByProgram(dailyStarts(db, days, now));
    } finally {
      db.close();
    }
  };
  /** The clock of the writer. A write sets it to the time of its rows, as the reader thread does. */
  let clock = T0;
  const writer = (): StartLogWriter => new StartLogWriter(path, { now: () => clock });
  const write = (log: StartLogWriter, starts: StartRow[]): void => {
    clock = Math.max(...starts.map((each) => each.at));
    log.write(starts, []);
  };
  beforeEach(() => {
    clock = T0;
  });
  /** Rows of 2 days: 3 starts and 1 adoption on 2026-11-17, and 2 starts on 2026-11-18. */
  function fixture(log: StartLogWriter): void {
    write(log, [row(T0, 1, 9, GIT, "git status", { parentCommand: BASH_CALL }), row(T0 + MIN, 2, 9, GIT, "git log", { parentCommand: BASH_CALL })]);
    // An adoption: the process ran 3 hours before the trace put it in a job.
    write(log, [row(T0 + 2 * MIN, 3, 9, NODE, "node a.js"), row(T0 + 3 * MIN, 4, 1, "C:\\Windows\\explorer.exe", "explorer", { created: msFiletime(T0 - 3 * HOUR), parentCommand: BASH_CALL })]);
    write(log, [row(T0 + 20 * HOUR, 5, 9, GIT, "git status", { parentCommand: BASH_CALL })]);
    write(log, [row(T0 + 30 * HOUR, 6, 9, NODE, "node b.js", { parentCommand: "node runner.mjs" })]);
  }

  it("adds the starts of the pruned rows to the counts of their day, with no adoption", () => {
    const log = writer();
    fixture(log);
    // The newest row is at T0 + 30 h, so the prune deletes the 4 rows of 2026-11-17 (with the adoption).
    expect(log.prune()).toMatchObject({ starts: 4, exits: 0 });
    log.close();
    expect(table()).toEqual([
      { day: "2026-11-17", owner: "", image: NODE, starts: 1 },
      { day: "2026-11-17", owner: "bash", image: GIT, starts: 2 },
    ]);
  });

  it("counts each row one time, also after a second prune and a restart of the writer", () => {
    const first = writer();
    fixture(first);
    first.prune();
    expect(first.prune()).toEqual({ starts: 0, exits: 0, texts: 0 });
    first.close();
    const before = table();
    // A new writer: the daemon restarted. Its prune does not count the rows of the first prune again.
    const second = writer();
    second.prune();
    expect(table()).toEqual(before);
    write(second, [row(T0 + 40 * HOUR, 7, 9, GIT, "git diff", { parentCommand: BASH_CALL })]);
    write(second, [row(T0 + 46 * HOUR, 8, 9, GIT, "git diff", { parentCommand: BASH_CALL })]);
    // The newest row is at T0 + 46 h: the prune deletes the row of T0 + 20 h.
    expect(second.prune()).toMatchObject({ starts: 1, exits: 0 });
    second.prune();
    second.close();
    expect(table()).toEqual([
      { day: "2026-11-17", owner: "", image: NODE, starts: 1 },
      { day: "2026-11-17", owner: "bash", image: GIT, starts: 2 },
      { day: "2026-11-18", owner: "bash", image: GIT, starts: 1 },
    ]);
    // The reader adds the live rows: each of the 7 starts counts one time.
    const rows = daily(3, T0 + 46 * HOUR);
    expect(rows).toEqual([
      { day: "2026-11-17", owner: "bash", image: GIT, starts: 2 },
      { day: "2026-11-17", owner: null, image: NODE, starts: 1 },
      { day: "2026-11-18", owner: "bash", image: GIT, starts: 2 },
      { day: "2026-11-18", owner: "node", image: NODE, starts: 1 },
      { day: "2026-11-19", owner: "bash", image: GIT, starts: 1 },
    ]);
    expect(rows.reduce((sum, each) => sum + each.starts, 0)).toBe(7);
  });

  it("adds the counts of a day and its live rows with no double count, and gives only the days of the span", () => {
    const log = writer();
    fixture(log);
    // Before the prune, all the rows are live.
    const live = daily(2, T0 + 30 * HOUR);
    log.prune();
    log.close();
    const after = daily(2, T0 + 30 * HOUR);
    expect(after).toEqual(live);
    expect(after).toEqual([
      { day: "2026-11-17", owner: "bash", image: GIT, starts: 2 },
      { day: "2026-11-17", owner: null, image: NODE, starts: 1 },
      { day: "2026-11-18", owner: "bash", image: GIT, starts: 1 },
      { day: "2026-11-18", owner: "node", image: NODE, starts: 1 },
    ]);
    // One day: only the day of `now`.
    expect(daily(1, T0 + 30 * HOUR).map((each) => each.day)).toEqual(["2026-11-18", "2026-11-18"]);
  });

  it(`keeps the counts of ${START_LOG_DAILY_KEEP_DAYS} days before the day of the newest row`, () => {
    const log = writer();
    write(log, [row(T0, 1, 9, GIT, "git a", { parentCommand: BASH_CALL })]);
    write(log, [row(T0 + DAY, 2, 9, GIT, "git b", { parentCommand: BASH_CALL })]);
    write(log, [row(T0 + 2 * DAY, 3, 9, GIT, "git c", { parentCommand: BASH_CALL })]);
    // The newest row is at T0 + 2 days: the prune deletes only the row of T0.
    log.prune();
    expect(table().map((each) => each.day)).toEqual(["2026-11-17"]);
    // The day of the newest row and the 399 days before it stay: 2026-11-18 is the first of them.
    write(log, [row(T0 + START_LOG_DAILY_KEEP_DAYS * DAY, 4, 9, GIT, "git d", { parentCommand: BASH_CALL })]);
    log.prune();
    log.close();
    expect(table()).toEqual([
      { day: "2026-11-18", owner: "bash", image: GIT, starts: 1 },
      { day: "2026-11-19", owner: "bash", image: GIT, starts: 1 },
    ]);
  });
});

describe("the holder of each start", () => {
  const GIT = "C:\\Program Files\\Git\\cmd\\git.exe";
  const BASH_CALL = '"C:\\Program Files\\Git\\bin\\bash.exe" -c "git status"';
  /** The holder and its kind of each start row, by pid. */
  const holders = (): { pid: number; holder: string | null; kind: string | null }[] => {
    const db = openStartLog(path);
    try {
      return db
        .prepare("SELECT s.pid AS pid, h.text AS holder, s.holder_kind AS kind FROM starts s LEFT JOIN texts h ON h.id = s.holder ORDER BY s.rowid")
        .all() as { pid: number; holder: string | null; kind: string | null }[];
    } finally {
      db.close();
    }
  };
  const owner = (start: StartRow, name: string, kind: StartOwner["kind"]): StartOwner => ({ key: start.key, pid: start.pid, at: start.at, owner: name, kind });
  let clock = T0;
  const writer = (): StartLogWriter => new StartLogWriter(path, { now: () => clock });
  beforeEach(() => {
    clock = T0;
  });

  it("puts the holder on the row of its key, pid and time, in the same write or a later one", () => {
    const log = writer();
    const a = row(T0, 11, 9, GIT, "git status", { parentCommand: BASH_CALL });
    const b = row(T0 + 10, 12, 9, GIT, "git log", { key: 2, parentCommand: BASH_CALL });
    const c = row(T0 + 20, 13, 9, GIT, "git diff", { key: 2 });
    log.write([a, b], [], [owner(a, "session:client", "session")]);
    clock = T0 + 1000;
    log.write([c], [], [owner(b, "build", "other")]);
    // An owner with the pid of a row but another time names no row: the start is another process.
    log.write([], [], [{ ...owner(c, "session:other", "session"), at: c.at + 1 }]);
    const stats = log.stats();
    log.close();
    expect(holders()).toEqual([
      { pid: 11, holder: "session:client", kind: "session" },
      { pid: 12, holder: "build", kind: "other" },
      { pid: 13, holder: null, kind: null },
    ]);
    expect(stats.owned).toBe(2);
    expect(stats.starts).toBe(3);
  });

  it(`gives no holder to a row older than ${START_LOG_OWNER_WAIT_MS / 60_000} minutes`, () => {
    const log = writer();
    const a = row(T0, 11, 9, GIT, "git status");
    log.write([a], []);
    clock = T0 + START_LOG_OWNER_WAIT_MS + 1000;
    log.write([row(clock, 12, 9, GIT, "git log")], []);
    log.write([], [], [owner(a, "session:client", "session")]);
    log.close();
    expect(holders().map((each) => each.holder)).toEqual([null, null]);
  });

  it("does not mix the holders of a job key that a new daemon uses again", () => {
    // The first daemon writes a row of key 2 and pid 40, and stops before the owner comes.
    const first = writer();
    const old = row(T0, 40, 9, GIT, "git status", { key: 2 });
    first.write([old], []);
    first.close();
    // The second daemon gives the keys from the start again: key 2 is now another job, with the same pid by chance.
    clock = T0 + 5000;
    const second = writer();
    const reused = row(T0 + 5000, 40, 9, GIT, "git log", { key: 2 });
    // A late owner of the old row comes to the new writer, with the owner of the new row.
    second.write([reused], [], [owner(old, "session:old", "session"), owner(reused, "session:new", "session")]);
    const stats = second.stats();
    second.close();
    expect(holders()).toEqual([
      { pid: 40, holder: null, kind: null },
      { pid: 40, holder: "session:new", kind: "session" },
    ]);
    expect(stats.owned).toBe(1);
  });

  it("gives the starts of one program from a time by its holder, with no adoption", () => {
    const gh = "C:\\Program Files\\GitHub CLI\\gh.exe";
    const log = writer();
    const early = row(T0, 1, 9, gh, "gh pr view");
    const a = row(T0 + MIN, 2, 9, gh, "gh pr view");
    const b = row(T0 + MIN, 3, 9, "/usr/bin/gh", "gh api x");
    const c = row(T0 + 2 * MIN, 4, 9, gh, "gh api y");
    const git = row(T0 + 2 * MIN, 5, 9, GIT, "git status");
    const adopted = row(T0 + 2 * MIN, 6, 1, gh, "gh run view", { created: msFiletime(T0 - 3 * HOUR) });
    clock = T0 + 2 * MIN;
    const client = [early, a, b].map((each) => owner(each, "session:client", "session"));
    log.write([early, a, b, c, git, adopted], [], [...client, owner(git, "nightly", "other"), owner(adopted, "nightly", "other")]);
    log.close();
    const db = openStartLog(path);
    try {
      expect(programStarts(db, "gh", T0 + MIN)).toEqual([
        { holder: "session:client", holderKind: "session", starts: 2 },
        { holder: null, holderKind: null, starts: 1 },
      ]);
      expect(programStarts(db, "gh", T0 + 3 * MIN)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps the holder in the counts of each day after a prune, and each start counts one time", () => {
    const log = writer();
    const a = row(T0, 1, 9, GIT, "git status", { parentCommand: BASH_CALL });
    const b = row(T0 + MIN, 2, 9, GIT, "git log", { parentCommand: BASH_CALL });
    const c = row(T0 + 2 * MIN, 3, 9, GIT, "git diff", { parentCommand: BASH_CALL });
    log.write([a, b, c], [], [owner(a, "session:client", "session"), owner(b, "session:client", "session"), owner(c, "nightly", "other")]);
    const live = row(T0 + 30 * HOUR, 4, 9, GIT, "git fetch", { parentCommand: BASH_CALL });
    clock = live.at;
    log.write([live], [], [owner(live, "session:client", "session")]);
    const read = (): ReturnType<typeof dailyStarts> => {
      const db = openStartLog(path);
      try {
        return dailyStarts(db, 2, T0 + 30 * HOUR);
      } finally {
        db.close();
      }
    };
    const before = read();
    expect(log.prune()).toMatchObject({ starts: 3 });
    log.close();
    const db = openStartLog(path);
    const table = db.prepare("SELECT day, holder, holder_kind, owner, image, starts FROM daily_starts ORDER BY holder").all();
    db.close();
    expect(table).toEqual([
      { day: "2026-11-17", holder: "nightly", holder_kind: "other", owner: "bash", image: GIT, starts: 1 },
      { day: "2026-11-17", holder: "session:client", holder_kind: "session", owner: "bash", image: GIT, starts: 2 },
    ]);
    const after = read();
    expect(after).toEqual(before);
    expect(dailyByHolder(after)).toEqual([
      { day: "2026-11-17", holder: "session:client", holderKind: "session", starts: 2 },
      { day: "2026-11-17", holder: "nightly", holderKind: "other", starts: 1 },
      { day: "2026-11-18", holder: "session:client", holderKind: "session", starts: 1 },
    ]);
    expect(dailyByProgram(after)).toEqual([
      { day: "2026-11-17", owner: "bash", image: GIT, starts: 3 },
      { day: "2026-11-18", owner: "bash", image: GIT, starts: 1 },
    ]);
  });

  it("keeps the counts of a file of step 5 with the holder '', and reads a file of step 5 with no holder", () => {
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE texts (id INTEGER PRIMARY KEY, hash INTEGER UNIQUE, text TEXT NOT NULL, last INTEGER NOT NULL);
      CREATE TABLE starts (at INTEGER NOT NULL, key INTEGER NOT NULL, pid INTEGER NOT NULL, ppid INTEGER, created INTEGER,
        image INTEGER, command INTEGER, parent_command INTEGER, reuse_ms INTEGER);
      CREATE TABLE exits (at INTEGER NOT NULL, key INTEGER NOT NULL, pid INTEGER NOT NULL, code INTEGER, created INTEGER);
      CREATE TABLE slow_steps (at INTEGER NOT NULL, kind TEXT NOT NULL, ms REAL NOT NULL, starts INTEGER, exits INTEGER, texts INTEGER,
        frames INTEGER, checkpointed INTEGER, lag_ms INTEGER, message_lag_ms INTEGER, queued_ms INTEGER);
      CREATE TABLE spreads (at INTEGER NOT NULL, since INTEGER NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, p50 REAL NOT NULL,
        p99 REAL NOT NULL, max REAL NOT NULL, histogram TEXT NOT NULL);
      CREATE TABLE daily_starts (day TEXT NOT NULL, owner TEXT NOT NULL, image TEXT NOT NULL, starts INTEGER NOT NULL,
        PRIMARY KEY (day, owner, image)) WITHOUT ROWID;
      INSERT INTO daily_starts VALUES ('2026-11-16', 'bash', '${GIT}', 5), ('2026-11-16', '', '', 2);
      INSERT INTO texts VALUES (1, NULL, '${GIT}', ${T0});
      INSERT INTO starts VALUES (${T0}, 1, 7, 9, NULL, 1, NULL, NULL, NULL);
      PRAGMA user_version = 5;`);
    old.close();
    // A newer reader reads the file of step 5 as it is: no holder.
    const read = (): ReturnType<typeof dailyStarts> => {
      const db = openStartLog(path);
      try {
        return dailyStarts(db, 2, T0);
      } finally {
        db.close();
      }
    };
    const v5 = read();
    const missOf = (): unknown => {
      const db = openStartLog(path);
      try {
        return startsOfPid(db, 7).map((each) => [each.image, each.miss]);
      } finally {
        db.close();
      }
    };
    expect(missOf()).toEqual([[GIT, null]]);
    expect(v5).toEqual([
      { day: "2026-11-16", holder: null, holderKind: null, owner: "bash", image: GIT, starts: 5 },
      { day: "2026-11-16", holder: null, holderKind: null, owner: null, image: null, starts: 2 },
      { day: "2026-11-17", holder: null, holderKind: null, owner: null, image: GIT, starts: 1 },
    ]);
    // The writer runs step 6: the counts stay, with the holder ''. Step 7 adds the reason of a start with no texts.
    const log = writer();
    log.close();
    expect(missOf()).toEqual([[GIT, null]]);
    const db = new DatabaseSync(path);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 8 });
    expect(db.prepare("SELECT day, holder, holder_kind, owner, image, starts FROM daily_starts ORDER BY owner").all()).toEqual([
      { day: "2026-11-16", holder: "", holder_kind: "", owner: "", image: "", starts: 2 },
      { day: "2026-11-16", holder: "", holder_kind: "", owner: "bash", image: GIT, starts: 5 },
    ]);
    expect(db.prepare("SELECT holder, holder_kind FROM starts").all()).toEqual([{ holder: null, holder_kind: null }]);
    db.close();
    expect(read()).toEqual(v5);
  });
});
