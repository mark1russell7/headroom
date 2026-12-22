import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { HEAVY_READER_MINUTES, isFileReader, ReaderWatch, withStartSession } from "./orphan-readers.ts";
import type { ProcessRecord } from "./orphans.ts";
import type { Sampler } from "./sampler.ts";
import { msFiletime, openStartLog, sessionOfStart, StartLogWriter, type StartOwner, type StartRow } from "./start-log.ts";
import { Store } from "./store.ts";
import type { Alert } from "./alerts.ts";
import type { ProcessInfo } from "./types.ts";

const S = 1000;
const MIN = 60 * S;
const T0 = 1_800_000_000_000;
const MB = 1024 * 1024;

const node = (pid: number, ppid: number, name: string, startedAt: number, readBytes?: number): ProcessInfo => ({ pid, ppid, name, privateMb: 200, workingMb: 200, startedAt, readBytes });

/** The files of one test: the session files and the log of the starts. */
let dir = "";
let log = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "headroom-readers-"));
  log = join(dir, "starts.db");
  mkdirSync(join(dir, "sessions"));
  writeFileSync(join(dir, "sessions", "kestrel.json"), JSON.stringify({ pid: 100, name: "kestrel", sessionId: "6f1c-kestrel" }));
  writeFileSync(join(dir, "sessions", "otter.json"), JSON.stringify({ pid: 110, name: "otter", sessionId: "9a2d-otter" }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const start = (at: number, pid: number, ppid: number | null, command: string): StartRow => ({
  at,
  key: 1,
  pid,
  ppid,
  created: msFiletime(at - 50),
  image: `C:\\bin\\${command.split(" ")[0]}.exe`,
  command,
  parentCommand: null,
  reuseMs: null,
});
const owned = (at: number, pid: number, owner: string): StartOwner => ({ key: 1, pid, at, owner, kind: owner.startsWith("session:") ? "session" : "other" });

/** This function writes the shell 200 of the session kestrel and its grep 300. The shell ends 20 ms after the start of grep. */
function writeLog(grepOwner: string): void {
  const writer = new StartLogWriter(log, { now: () => T0 });
  writer.write([start(T0, 200, 100, "bash -c grep"), start(T0 + S, 300, 200, "grep -r token /")], [{ at: T0 + S + 20, key: 1, pid: 200, exitCode: 0, created: msFiletime(T0 - 50) }], [
    owned(T0, 200, "session:kestrel"),
    owned(T0 + S, 300, grepOwner),
  ]);
  writer.close();
}

/** The engine on a computer where grep 300 lost its parent before the first read. */
class Fixture {
  now: number = T0 + 5 * S;
  availableMb = 9000;
  processes: ProcessInfo[] = [
    node(4, 0, "System", 0),
    node(100, 4, "claude.exe", T0 - 60 * MIN),
    node(110, 4, "claude.exe", T0 - 60 * MIN),
    node(300, 200, "grep.exe", T0 + S - 50),
  ];
  readonly stops: number[] = [];
  readonly engine: Engine;

  constructor() {
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: this.availableMb, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => this.processes,
      commandLine: (pid) => (pid === 300 ? "grep -r token /" : null),
      processStart: (pid) => this.processes.find((each) => each.pid === pid)?.startedAt,
      close: () => undefined,
    };
    this.engine = new Engine({ sampler, store: new Store(":memory:"), now: () => this.now, sessionsDir: join(dir, "sessions"), startLogPath: log, reserveMb: 2000, stopProcess: (pid) => this.stops.push(pid) });
  }

  /** This function runs the engine for a time, with one read each 10 s. */
  run(ms: number, each: () => void = () => undefined): void {
    for (const end = this.now + ms; this.now < end; ) {
      this.now += 10 * S;
      each();
      this.engine.tick();
    }
  }

  notices(): Alert[] {
    return this.engine.alerts().active.filter((alert) => alert.id.startsWith("reader:"));
  }
}

describe("the session of a start in the log", () => {
  const read = (pid: number, created: number): string | null => {
    const db = openStartLog(log);
    try {
      return sessionOfStart(db, pid, created);
    } finally {
      db.close();
    }
  };

  it("comes from the row of the process, or from its parents", () => {
    writeLog("session:kestrel");
    expect(read(300, T0 + S - 50)).toBe("kestrel");
    rmSync(log);
    writeLog("other");
    expect(read(300, T0 + S - 50)).toBe("kestrel");
  });

  it("is null for another process with the pid", () => {
    writeLog("session:kestrel");
    expect(read(300, T0 + 5 * S)).toBeNull();
    expect(read(301, T0 + S - 50)).toBeNull();
  });

  it("does not go through a parent pid that ended before the child", () => {
    const writer = new StartLogWriter(log, { now: () => T0 });
    writer.write([start(T0, 200, 100, "bash -c x"), start(T0 + 2 * S, 300, 200, "grep x")], [{ at: T0 + S, key: 1, pid: 200, exitCode: 0, created: msFiletime(T0 - 50) }], [owned(T0, 200, "session:kestrel")]);
    writer.close();
    expect(read(300, T0 + 2 * S - 50)).toBeNull();
  });
});

describe("the notice of an orphan reader", () => {
  it("goes to the session that the log of the starts names", () => {
    writeLog("other");
    const on = new Fixture();
    on.engine.tick();
    on.run(50 * S);
    expect(on.notices()).toEqual([]);
    on.run(20 * S);
    expect(on.notices()).toMatchObject([{ kind: "reader", pid: 300, severity: "warning", sessions: ["kestrel"] }]);
    expect(on.notices()[0]?.message).toContain("Command: grep -r token /. The session kestrel started it. Stop it with: headroom reap 300");
    expect(on.engine.flaggedReaders()).toEqual({ now: { orphan: 1, rate: 0 }, total: { orphan: 1, rate: 0 } });
    // Under the reserve, the same notice is critical.
    on.availableMb = 1500;
    on.run(10 * S);
    expect(on.notices()).toMatchObject([{ severity: "critical" }]);
    // The notice ends with the process.
    on.processes = on.processes.filter((each) => each.pid !== 300);
    on.run(20 * S);
    expect(on.notices()).toEqual([]);
    expect(on.engine.flaggedReaders()).toEqual({ now: { orphan: 0, rate: 0 }, total: { orphan: 1, rate: 0 } });
    on.engine.close();
  });

  it("names no session with no log", () => {
    const on = new Fixture();
    on.engine.tick();
    on.run(70 * S);
    expect(on.notices()[0]?.sessions).toBeUndefined();
    expect(on.notices()[0]?.message).toContain("No record names its session.");
    on.engine.close();
  });
});

describe("the reap of an orphan with no session in its record", () => {
  it("stops it for its own session, and only asks for another session", () => {
    writeLog("other");
    const on = new Fixture();
    on.engine.tick();
    expect(on.engine.reapList()).toMatchObject([{ pid: 300, session: "kestrel", sessionId: "6f1c-kestrel" }]);
    expect(on.engine.reap(300, { name: "otter", id: "9a2d-otter" })).toMatchObject({ outcome: "asked" });
    expect(on.stops).toEqual([]);
    expect(on.engine.reap(300, { name: "kestrel", id: "6f1c-kestrel" })).toMatchObject({ outcome: "stopped" });
    expect(on.stops).toEqual([300]);
    on.engine.close();
  });

  it("needs the owner of the machine when no log names a session", () => {
    const on = new Fixture();
    on.engine.tick();
    expect(on.engine.reap(300, { name: "kestrel", id: "6f1c-kestrel" })).toMatchObject({ outcome: "needs-owner" });
    expect(on.stops).toEqual([]);
    on.engine.close();
  });

  it("gives no session ID when two running sessions have the name, or the session is newer", () => {
    const record: ProcessRecord = { pid: 300, created: T0, owner: "other", session: null, sessionId: null, command: null, firstSeen: T0, ppid: 200, parentCreated: 0 };
    const session = (pid: number, id: string) => ({ pid, name: "kestrel", sessionId: id, status: null, cwd: null });
    const processes = [node(100, 4, "claude.exe", T0 - MIN), node(101, 4, "claude.exe", T0 - MIN), node(102, 4, "claude.exe", T0 + MIN)];
    expect(withStartSession(record, "kestrel", [session(100, "a")], processes)).toMatchObject({ session: "kestrel", sessionId: "a" });
    expect(withStartSession(record, "kestrel", [session(100, "a"), session(101, "b")], processes)).toMatchObject({ sessionId: null });
    expect(withStartSession(record, "kestrel", [session(102, "c")], processes)).toMatchObject({ sessionId: null });
  });
});

describe("the notice of a heavy reader", () => {
  it("needs the read limit in each of the last five minutes, also with a live parent", () => {
    const on = new Fixture();
    const reader = (bytes: number): ProcessInfo => node(301, 100, "rg.exe", T0, bytes);
    let bytes = 0;
    let rate = 600;
    const read = (): void => {
      bytes += (rate * MB) / 6;
      on.processes = [...on.processes.filter((each) => each.pid !== 300 && each.pid !== 301), reader(bytes)];
    };
    read();
    on.engine.tick();
    on.run((HEAVY_READER_MINUTES - 1) * MIN + 50 * S, read);
    expect(on.notices()).toEqual([]);
    on.run(10 * S, read);
    expect(on.notices()).toMatchObject([{ pid: 301, sessions: ["kestrel"] }]);
    expect(on.notices()[0]?.message).toContain("It reads 600 MB each minute.");
    // One minute below the limit ends the notice.
    rate = 100;
    on.run(70 * S, read);
    expect(on.notices()).toEqual([]);
    on.engine.close();
  });

  it("is off with a limit of 0, and starts again after a clear", () => {
    const watch = new ReaderWatch();
    const at = (minute: number, limit: number): number => watch.observe(T0 + minute * MIN, [node(301, 100, "rg", T0, minute * 900 * MB)], () => undefined, limit).length;
    for (let minute = 0; minute <= 8; minute += 1) expect(at(minute, 0)).toBe(0);
    watch.clear();
    expect([20, 21, 22, 23, 24].map((minute) => at(minute, 500))).toEqual([0, 0, 0, 0, 0]);
    expect(at(25, 500)).toBe(1);
  });

  it("knows the search programs", () => {
    expect(["grep.exe", "find", "RG.EXE", "findstr.exe"].map(isFileReader)).toEqual([true, true, true, true]);
    expect(["node.exe", "tail", "claude"].map(isFileReader)).toEqual([false, false, false]);
  });
});
