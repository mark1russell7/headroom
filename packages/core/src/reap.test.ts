import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import type { ProcessRecord } from "./orphans.ts";
import {
  hostsKept,
  liveSession,
  namesSessionFiles,
  ownSession,
  reapCandidates,
  reapGate,
  reapNotice,
  reapStep,
  SHADOW_MIN_MS,
  ShadowTracker,
  stdoutKindOf,
  writesFile,
  type AutoReapEvent,
  type ShadowTally,
  type StdoutKind,
} from "./reap.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = 1_800_000_000_000;
/** A transcript of a session, with made-up names. */
const TRANSCRIPT = "C:\\Users\\<you>\\.claude\\projects\\D--work-kestrel\\2b7e1c55-0d4f-4c1e-9a65-3f2f8f1d9c10.jsonl";
const GREP_LINE = `"C:\\Program Files\\Git\\usr\\bin\\grep.exe" -c "tool_use" ${TRANSCRIPT}`;
const GREP_COMMAND = `grep -c "tool_use" ${TRANSCRIPT}`;
const KESTREL = { name: "kestrel", id: "6f1c-kestrel" };
const OTTER = { name: "otter", id: "9a2d-otter" };

function node(pid: number, ppid: number, name: string, startedAt: number, privateMb = 10): ProcessInfo {
  return { pid, ppid, name, privateMb, workingMb: privateMb, startedAt };
}

/** The record of a process of the session kestrel, made while its parent 200 ran. */
function record(pid: number, created: number, command: string | null, parentCreated = T0 - 4 * HOUR): ProcessRecord {
  return { pid, created, ppid: 200, parentCreated, owner: "session:kestrel", session: "kestrel", sessionId: "6f1c-kestrel", command, firstSeen: T0 - 3 * HOUR };
}

describe("the rule of the shadow log (H183)", () => {
  it("finds a transcript or a scratchpad folder of a session in a command line", () => {
    expect(namesSessionFiles(GREP_COMMAND)).toBe(true);
    expect(namesSessionFiles("rg -n x ~/.claude/projects/-work-kestrel/")).toBe(true);
    expect(namesSessionFiles("cat C:\\Users\\<you>\\AppData\\Local\\Temp\\claude\\0a1b\\5c6d\\scratchpad\\out.txt")).toBe(true);
    expect(namesSessionFiles("grep -r x D:\\work\\kestrel\\src")).toBe(false);
    expect(namesSessionFiles("grep -r x D:\\work\\scratchpad")).toBe(false);
  });

  it("finds an output file in the arguments of sort only", () => {
    expect(writesFile(`sort -o D:\\out.txt ${TRANSCRIPT}`)).toBe(true);
    expect(writesFile(`sort -uo D:\\out.txt ${TRANSCRIPT}`)).toBe(true);
    expect(writesFile(`sort --output=D:\\out.txt ${TRANSCRIPT}`)).toBe(true);
    expect(writesFile(`sort -n ${TRANSCRIPT}`)).toBe(false);
    expect(writesFile(`grep -o tool_use ${TRANSCRIPT}`)).toBe(false);
  });

  it("reads the kind of a standard output from its link on Linux", () => {
    const kinds: Record<string, StdoutKind> = {
      "pipe:[40213]": "pipe",
      "socket:[40214]": "socket",
      "/dev/null": "null",
      "/dev/pts/3": "terminal",
      "/srv/data/out.txt": "file",
      "/tmp/out.txt (deleted)": "file",
      "anon_inode:[eventfd]": "unknown",
      "/dev/sda1": "unknown",
      "": "unknown",
    };
    for (const [link, kind] of Object.entries(kinds)) expect(stdoutKindOf(link)).toBe(kind);
  });

  it("puts the real case in the log after 30 minutes above 500 MB, and keeps a writer out", () => {
    const tracker = new ShadowTracker();
    let grepMb = 1536;
    let stdout: StdoutKind = "unknown";
    const processes = (): ProcessInfo[] => [
      node(100, 4, "claude.exe", T0 - 5 * HOUR),
      // The shell 200 ended. grep.exe holds 1.5 GB and started 3.5 hours ago.
      node(27308, 200, "grep.exe", T0 - 3.5 * HOUR, grepMb),
      // A writer: sort writes its output to a file.
      node(27400, 200, "sort.exe", T0 - 3.5 * HOUR, 900),
      // A reader with a live parent is no orphan.
      node(27500, 100, "rg.exe", T0 - 3.5 * HOUR, 900),
      // An orphan reader of a folder that is not a session folder.
      node(27600, 200, "cat.exe", T0 - 3.5 * HOUR, 900),
    ];
    const records = new Map<number, ProcessRecord>([
      [27308, record(27308, T0 - 3.5 * HOUR, GREP_COMMAND)],
      [27400, record(27400, T0 - 3.5 * HOUR, `sort -o D:\\work\\sorted.txt ${TRANSCRIPT}`)],
      [27500, { ...record(27500, T0 - 3.5 * HOUR, `rg tool_use ${TRANSCRIPT}`), ppid: 100, parentCreated: T0 - 5 * HOUR }],
      [27600, record(27600, T0 - 3.5 * HOUR, "cat D:\\work\\kestrel\\big.log")],
    ]);
    const recordOf = (info: ProcessInfo) => records.get(info.pid);
    const sample = (at: number) => tracker.sample(at, processes(), recordOf, () => stdout);
    expect(sample(T0)).toEqual([]);
    expect(sample(T0 + SHADOW_MIN_MS)).toEqual([]);
    const [match, ...rest] = sample(T0 + SHADOW_MIN_MS + MIN);
    expect(rest).toEqual([]);
    expect(match).toMatchObject({ pid: 27308, name: "grep.exe", privateMb: 1536, ageMs: 3.5 * HOUR + SHADOW_MIN_MS + MIN, session: "kestrel", sessionId: "6f1c-kestrel", aboveSince: T0, stdout: "unknown" });
    expect(match?.command).toBe(GREP_COMMAND);
    // A standard output to a file makes grep a writer.
    stdout = "file";
    expect(sample(T0 + SHADOW_MIN_MS + 2 * MIN)).toEqual([]);
    stdout = "pipe";
    expect(sample(T0 + SHADOW_MIN_MS + 3 * MIN).map((each) => each.pid)).toEqual([27308]);
    // A read below the line starts the time again.
    grepMb = 400;
    expect(sample(T0 + SHADOW_MIN_MS + 4 * MIN)).toEqual([]);
    grepMb = 1536;
    expect(sample(T0 + SHADOW_MIN_MS + 5 * MIN)).toEqual([]);
    expect(sample(T0 + 2 * SHADOW_MIN_MS + 6 * MIN).map((each) => each.aboveSince)).toEqual([T0 + SHADOW_MIN_MS + 5 * MIN]);
  });

  it("does not log a reader whose parent has a reused ID, and does not give a new reader the time of an old one with the same ID", () => {
    const tracker = new ShadowTracker();
    const log = (at: number, processes: ProcessInfo[], records: ProcessRecord[]) =>
      tracker.sample(at, processes, (info) => records.find((each) => each.pid === info.pid && each.created === info.startedAt), () => "pipe").map((each) => each.pid);
    // The ID 200 of the ended shell went to a new shell. The first reader is from the old shell, and the second one is a child of the new shell.
    const shell = node(200, 4, "bash.exe", T0 - HOUR, 5);
    const old = node(27308, 200, "grep.exe", T0 - 3.5 * HOUR, 1536);
    const child = node(27310, 200, "grep.exe", T0 - MIN, 1536);
    const records = [record(27308, T0 - 3.5 * HOUR, GREP_COMMAND), record(27310, T0 - MIN, GREP_COMMAND, T0 - HOUR)];
    expect(log(T0, [shell, old, child], records)).toEqual([]);
    expect(log(T0 + SHADOW_MIN_MS + MIN, [shell, old, child], records)).toEqual([27308]);
    // The old reader ended, and a new orphan reader got its ID between two reads. Its 30 minutes start at its own first read.
    const next = node(27308, 200, "grep.exe", T0 + SHADOW_MIN_MS + 2 * MIN, 1536);
    const nextRecords = [record(27308, T0 + SHADOW_MIN_MS + 2 * MIN, GREP_COMMAND)];
    expect(log(T0 + SHADOW_MIN_MS + 3 * MIN, [next], nextRecords)).toEqual([]);
    expect(log(T0 + 2 * SHADOW_MIN_MS + 3 * MIN, [next], nextRecords)).toEqual([]);
    expect(log(T0 + 2 * SHADOW_MIN_MS + 4 * MIN, [next], nextRecords)).toEqual([27308]);
  });
});

describe("the candidates of headroom reap (H183)", () => {
  it("lists a process whose parent ID is in use by a younger process, and not a process whose parent is not proven gone", () => {
    const processes = [
      node(100, 4, "claude.exe", T0 - 5 * HOUR),
      // A new process has the ID of the ended shell 200. It started after grep, so it is not the parent.
      node(200, 4, "node.exe", T0 - MIN),
      node(27308, 200, "grep.exe", T0 - 3.5 * HOUR, 1536),
      // The parent of this process started before it, and the record has no start of the parent: the parent is not proven gone.
      node(27700, 300, "grep.exe", T0 - HOUR, 700),
      node(300, 4, "bash.exe", T0 - 2 * HOUR, 5),
      // A new process with no start has the ID of the ended parent 400. It started after the read of the starts, so it is
      // not the parent of an older process (H212).
      node(27900, 400, "grep.exe", T0 - HOUR, 800),
      { pid: 400, ppid: 4, name: "node.exe", privateMb: 5, workingMb: 5 },
      // A process with no record is not listed, because no record proves its owner.
      node(27800, 999, "grep.exe", T0 - HOUR, 700),
    ];
    const records = new Map<number, ProcessRecord>([
      [27308, record(27308, T0 - 3.5 * HOUR, GREP_COMMAND)],
      [27700, { ...record(27700, T0 - HOUR, GREP_COMMAND), ppid: 300, parentCreated: 0 }],
      [27900, { ...record(27900, T0 - HOUR, GREP_COMMAND, T0 - 2 * HOUR), ppid: 400 }],
    ]);
    const list = reapCandidates(processes, (info) => records.get(info.pid), T0);
    expect(list.map((each) => each.pid)).toEqual([27308, 27900]);
    expect(list[0]).toMatchObject({ privateMb: 1536, ageMs: 3.5 * HOUR, session: "kestrel", command: GREP_COMMAND });
  });

  it("lists the orphans with no session only with all", () => {
    const processes = [node(27308, 200, "grep.exe", T0 - HOUR, 600)];
    const plain = { ...record(27308, T0 - HOUR, "grep x y"), owner: "other", session: null, sessionId: null };
    expect(reapCandidates(processes, () => plain, T0)).toEqual([]);
    expect(reapCandidates(processes, () => plain, T0, true).map((each) => each.pid)).toEqual([27308]);
  });

  it("does not list the process of a session, also when the parent of the session ended", () => {
    const own = { ...record(100, T0 - HOUR, "claude"), ppid: 50 };
    // A claude program stays out by its name, also when no session file names it.
    expect(reapCandidates([node(100, 50, "claude.exe", T0 - HOUR, 600)], () => own, T0, true)).toEqual([]);
    // Another program stays out when the engine gives it as the process of a session.
    const other = [node(100, 50, "node.exe", T0 - HOUR, 600)];
    expect(reapCandidates(other, () => own, T0).map((each) => each.pid)).toEqual([100]);
    expect(reapCandidates(other, () => own, T0, true, new Set([100]))).toEqual([]);
  });

  it("does not list a process with a session, the daemon or a lease client below it (H183)", () => {
    // A terminal whose parent ended hosts a shell, and the shell hosts a session.
    const terminal = node(300, 200, "WindowsTerminal.exe", T0 - 2 * HOUR, 900);
    const shell = node(310, 300, "pwsh.exe", T0 - 2 * HOUR, 80);
    const grep = node(400, 200, "grep.exe", T0 - HOUR, 500);
    const recordOf = (info: ProcessInfo): ProcessRecord => ({ ...record(info.pid, info.startedAt ?? 0, null), ppid: info.ppid, parentCreated: 0 });
    const withSession = [terminal, shell, node(320, 310, "claude.exe", T0 - HOUR, 600), grep];
    expect(reapCandidates(withSession, recordOf, T0).map((each) => each.pid)).toEqual([400]);
    expect(hostsKept(terminal, withSession, new Set())).toBe(true);
    // A process of `kept` below it, for example a lease client, also keeps it out.
    const withClient = [terminal, shell, node(320, 310, "node.exe", T0 - HOUR, 600), grep];
    expect(reapCandidates(withClient, recordOf, T0).map((each) => each.pid)).toEqual([300, 400]);
    expect(reapCandidates(withClient, recordOf, T0, false, new Set([320])).map((each) => each.pid)).toEqual([400]);
    // A child that started before its parent has a reused parent ID: it is not below the terminal.
    const reused = [terminal, node(330, 300, "claude.exe", T0 - 3 * HOUR, 600), grep];
    expect(hostsKept(terminal, reused, new Set())).toBe(false);
    expect(reapCandidates(reused, recordOf, T0).map((each) => each.pid)).toEqual([300, 400]);
    // A child with no start proves no order, so it counts: a false keep is safe.
    const unknown = [terminal, { pid: 340, ppid: 300, name: "claude.exe", privateMb: 600, workingMb: 600 }, grep];
    expect(hostsKept(terminal, unknown, new Set())).toBe(true);
  });

  it("stops only a process of the session that asks, and needs the owner of the machine when no session runs", () => {
    const live = { pid: 100, name: "kestrel", sessionId: "6f1c-kestrel", status: null, cwd: null };
    const kestrel = record(27308, T0, GREP_COMMAND);
    expect(ownSession(kestrel, KESTREL)).toBe(true);
    expect(ownSession(kestrel, OTTER)).toBe(false);
    // The IDs decide over the names.
    expect(ownSession(kestrel, { name: "kestrel", id: "0000-other" })).toBe(false);
    // A record of an older version has no ID. When the caller has an ID, the names do not prove the session: a new
    // session can have the name of an ended session.
    expect(ownSession({ session: "kestrel", sessionId: null }, OTTER)).toBe(false);
    expect(ownSession({ session: "kestrel", sessionId: null }, { name: "kestrel", id: "6f1c-kestrel" })).toBe(false);
    // Only when the caller has no ID either, the names decide.
    expect(ownSession({ session: "kestrel", sessionId: null }, { name: "kestrel", id: "" })).toBe(true);
    expect(ownSession(kestrel, null)).toBe(false);
    expect(reapStep(kestrel, KESTREL, live)).toBe("stop");
    expect(reapStep(kestrel, OTTER, live)).toBe("ask");
    expect(reapStep(kestrel, OTTER, undefined)).toBe("needs-owner");
    expect(reapStep(kestrel, null, live)).toBe("ask");
  });

  it("needs the ID of the caller when the record or the session has an ID (H183)", () => {
    const live = { pid: 100, name: "kestrel", sessionId: "6f1c-kestrel", status: null, cwd: null };
    const kestrel = record(27308, T0, GREP_COMMAND);
    const noId = { name: "kestrel", id: "" };
    // The record has an ID: a caller with the name and no ID does not prove the session.
    expect(ownSession(kestrel, noId)).toBe(false);
    expect(reapStep(kestrel, noId, live)).toBe("ask");
    // The running session has an ID: a caller with no ID is not that session, also when the record has no ID.
    expect(reapStep({ session: "kestrel", sessionId: null }, noId, live)).toBe("ask");
    // Only when neither has an ID, the names decide.
    expect(reapStep({ session: "kestrel", sessionId: null }, noId, { ...live, sessionId: "" })).toBe("stop");
    // A record with no ID cannot prove its session to a caller with an ID: two sessions can have one name.
    expect(reapStep({ session: "kestrel", sessionId: null }, KESTREL, live)).toBe("needs-owner");
    expect(reapStep({ session: "kestrel", sessionId: null }, OTTER, live)).toBe("needs-owner");
  });

  it("stops only when the running session of the record is the caller (H183)", () => {
    const kestrel = record(27308, T0, GREP_COMMAND);
    // The session kestrel ended. A caller with its name and its ID gets no stop: the process needs the owner of the machine.
    expect(reapStep(kestrel, KESTREL, undefined)).toBe("needs-owner");
  });

  it("finds the running session of a record with no ID only when the session started before the process (H183)", () => {
    const older = { session: "kestrel", sessionId: null, created: T0 - 3 * HOUR };
    const processes = [node(100, 4, "claude.exe", T0 - 5 * HOUR), node(120, 4, "claude.exe", T0 - HOUR)];
    const first = { pid: 100, name: "kestrel", sessionId: "6f1c-kestrel", status: null, cwd: null };
    const restarted = { pid: 120, name: "kestrel", sessionId: "7e3a-kestrel", status: null, cwd: null };
    // The session that ran before the process can be its session.
    expect(liveSession(older, [first], processes)?.pid).toBe(100);
    // A new session with the same name started after the process, so it is not the session of the process.
    expect(liveSession(older, [restarted], processes)).toBeUndefined();
    expect(reapStep(older, { name: "kestrel", id: "7e3a-kestrel" }, liveSession(older, [restarted], processes))).toBe("needs-owner");
    // A record with no start cannot prove the order.
    expect(liveSession({ ...older, created: 0 }, [first], processes)).toBeUndefined();
    // The ID of a record decides with no order of the starts.
    expect(liveSession({ session: "kestrel", sessionId: "7e3a-kestrel", created: T0 - 3 * HOUR }, [restarted], processes)?.pid).toBe(120);
  });

  it("gives the text of a request with the memory, the age and the end of the command line", () => {
    const [candidate] = reapCandidates([node(27308, 200, "grep.exe", T0 - 3.5 * HOUR, 1536)], () => record(27308, T0 - 3.5 * HOUR, GREP_COMMAND), T0);
    if (candidate === undefined) throw new Error("no candidate");
    const ask = reapNotice(candidate, "ask", OTTER);
    expect(ask).toContain("grep.exe (pid 27308) holds 1.5 GB of private memory, and its parent ended. It started 3 h 30 min ago.");
    expect(ask).toContain("2b7e1c55-0d4f-4c1e-9a65-3f2f8f1d9c10.jsonl");
    expect(ask).toContain("The session otter asks the session kestrel to stop it with: headroom reap 27308");
    expect(reapNotice(candidate, "needs-owner", null)).toContain("Its session kestrel does not run, so it needs the owner of the machine.");
    expect(reapNotice({ ...candidate, sessionId: null }, "needs-owner", KESTREL)).toContain(
      "Its record names the session kestrel with no ID, and no session can prove that the process is its own, so it needs the owner of the machine.",
    );
  });
});

describe("the gate of the automatic reap", () => {
  const DAY = 24 * HOUR;
  const tally = (change: Partial<ShadowTally> = {}): ShadowTally => ({ firstAt: T0, cases: 3, right: 3, wrong: 0, unread: 0, ...change });

  it("opens only after 7 days of the log with a verdict on each case and no wrong case", () => {
    expect(reapGate(tally(), T0 + 7 * DAY)).toMatchObject({ open: true, cases: 3, spanMs: 7 * DAY, needMs: 7 * DAY });
    expect(reapGate(tally(), T0 + 7 * DAY - 1)).toMatchObject({ open: false, reason: expect.stringContaining("the gate needs 7 d") });
    expect(reapGate(tally({ right: 2, unread: 1 }), T0 + 30 * DAY)).toMatchObject({ open: false, reason: "1 case has no verdict" });
    expect(reapGate(tally({ right: 1, wrong: 2 }), T0 + 30 * DAY)).toMatchObject({ open: false, reason: "2 cases are wrong" });
    // An empty log is no proof.
    expect(reapGate({ firstAt: null, cases: 0, right: 0, wrong: 0, unread: 0 }, T0)).toMatchObject({ open: false, spanMs: 0, reason: "the shadow log has no case" });
  });
});

describe("Engine reap (H183)", () => {
  let dir: string;
  let sessions: string;
  let now: number;
  let shell: boolean;
  let kestrelRuns: boolean;
  /** The name of the process of the session kestrel. On Linux a session can run as `node`. */
  let kestrelName: string;
  /** The terminal 50 is the parent of the process of the session kestrel. */
  let terminal: boolean;
  /** A new session with the name kestrel: the process 120 that started after grep.exe. */
  let restarted: boolean;
  let extra: ProcessInfo[];
  let grep: ProcessInfo | null;
  let liveStart: (pid: number) => number | undefined;
  let stops: number[];
  let engine: Engine;

  const list = (): ProcessInfo[] => [
    node(4, 0, "System", 0),
    ...(terminal ? [node(50, 4, "WindowsTerminal.exe", T0 - 6 * HOUR)] : []),
    ...(kestrelRuns ? [node(100, 50, kestrelName, T0 - 5 * HOUR)] : []),
    node(110, 4, "claude.exe", T0 - HOUR),
    ...(restarted ? [node(120, 4, "claude.exe", T0 + 5_000)] : []),
    ...(shell ? [node(200, 100, "bash.exe", T0 - 3.5 * HOUR - MIN)] : []),
    ...(grep === null ? [] : [grep]),
    ...extra,
  ];

  let stdout: StdoutKind;
  /** The images of the processes, by process ID, for a sampler that reads them. */
  const withImages = (images: Record<number, string>, services: string[] = []): Sampler => ({ ...makeSampler(), programPath: (pid) => images[pid], servicePrograms: () => services });

  const makeSampler = (withStart = true): Sampler => ({
    memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: list,
    commandLine: (pid) => (pid === 27308 ? GREP_LINE : null),
    ...(withStart ? { processStart: (pid: number) => liveStart(pid) } : {}),
    stdoutKind: () => stdout,
    close: () => undefined,
  });

  /** This function makes an engine that reads the processes while the shell runs, and again after the shell ended. */
  const start = (sampler: Sampler = makeSampler(), stopProcess: (pid: number) => void = (pid) => stops.push(pid), store: Store = new Store(":memory:")): Engine => {
    now = T0;
    shell = true;
    const made = new Engine({ sampler, store, now: () => now, sessionsDir: sessions, stopProcess });
    made.tick();
    // The shell ends, and grep.exe stays.
    shell = false;
    now += 10_000;
    made.tick();
    return made;
  };

  /** This function closes the engine of `beforeEach` and makes a new one. */
  const restart = (sampler?: Sampler, stopProcess?: (pid: number) => void, store?: Store): void => {
    engine.close();
    engine = start(sampler, stopProcess, store);
  };

  /**
   * The engine keeps its own process, by its ID. Windows gave a test process the ID of a process of the fixtures (1832,
   * 1900 or 2200), and then the engine kept that one too. Thus these tests have an ID that no fixture has.
   */
  const setOwnId = (id: number): void => void Object.defineProperty(process, "pid", { value: id, configurable: true });
  const realId = process.pid;

  beforeEach(() => {
    setOwnId(900_001);
    dir = mkdtempSync(join(tmpdir(), "headroom-reap-"));
    sessions = join(dir, "sessions");
    mkdirSync(sessions);
    writeFileSync(join(sessions, "kestrel.json"), JSON.stringify({ pid: 100, name: "kestrel", sessionId: "6f1c-kestrel" }));
    writeFileSync(join(sessions, "otter.json"), JSON.stringify({ pid: 110, name: "otter", sessionId: "9a2d-otter" }));
    kestrelRuns = true;
    kestrelName = "claude.exe";
    terminal = true;
    restarted = false;
    extra = [];
    // The real case: grep.exe over a transcript, 1.5 GB private, 3.5 hours old.
    grep = node(27308, 200, "grep.exe", T0 - 3.5 * HOUR, 1536);
    liveStart = (pid) => list().find((each) => each.pid === pid)?.startedAt;
    stops = [];
    stdout = "pipe";
    engine = start();
  });

  afterEach(() => {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
    setOwnId(realId);
  });

  it("lists the real case and puts it in the shadow log, with the automatic reap off", () => {
    expect(engine.reapList()).toEqual([
      {
        pid: 27308,
        created: T0 - 3.5 * HOUR,
        name: "grep.exe",
        privateMb: 1536,
        ageMs: 3.5 * HOUR + 10_000,
        owner: "session:kestrel",
        session: "kestrel",
        sessionId: "6f1c-kestrel",
        command: GREP_COMMAND,
      },
    ]);
    expect(engine.reapShadow()).toMatchObject({ auto: false, minMb: 500, minMs: SHADOW_MIN_MS, stdoutKnown: true, rows: [] });
    now = T0 + SHADOW_MIN_MS + MIN;
    engine.tick();
    now += 10_000;
    engine.tick();
    const view = engine.reapShadow();
    expect(view.rows).toEqual([
      {
        pid: 27308,
        created: T0 - 3.5 * HOUR,
        name: "grep.exe",
        firstAt: T0 + SHADOW_MIN_MS + MIN,
        lastAt: T0 + SHADOW_MIN_MS + MIN + 10_000,
        aboveSince: T0,
        samples: 2,
        privateMb: 1536,
        peakMb: 1536,
        owner: "session:kestrel",
        session: "kestrel",
        sessionId: "6f1c-kestrel",
        command: GREP_COMMAND,
        stdout: "pipe",
        verdict: null,
        verdictBy: null,
        verdictAt: null,
        autoAt: null,
      },
    ]);
    // The setting alone stops no process: the gate is closed.
    expect(engine.setConfig({ reapAuto: true }).reapAuto).toBe(true);
    now += 10_000;
    engine.tick();
    expect(stops).toEqual([]);
    expect(engine.reapShadow().auto).toBe(true);
    expect(() => engine.setConfig({ reapAuto: "yes" as unknown as boolean })).toThrow(RangeError);
  });

  describe("the automatic reap", () => {
    const DAY = 24 * HOUR;
    let events: AutoReapEvent[];
    let store: Store;

    /** This function puts an old case with a verdict in the log, turns the setting on, and brings grep.exe over the line. */
    const prepare = (verdict: "right" | "wrong" | null = "right", ageMs = 8 * DAY, stopProcess?: (pid: number) => void, reapAuto = true): void => {
      store = new Store(":memory:");
      const old = { pid: 900, created: T0 - 10 * DAY, name: "rg.exe", privateMb: 900, ageMs: DAY, owner: "session:kestrel", session: "kestrel", sessionId: "6f1c-kestrel", command: "rg x", aboveSince: T0 - ageMs, stdout: "pipe" as const };
      store.saveShadow(T0 - ageMs, [old]);
      if (verdict !== null) store.saveVerdict(900, old.created, verdict, null, T0 - DAY);
      restart(undefined, stopProcess, store);
      events = [];
      engine.onAutoReap((event) => events.push(event));
      engine.setConfig({ reapAuto });
      // The first read above the line was at T0.
      now = T0 + SHADOW_MIN_MS - MIN;
      engine.tick();
      expect(stops).toEqual([]);
      now = T0 + SHADOW_MIN_MS + MIN;
      engine.tick();
    };
    const again = (): void => {
      now += 10_000;
      engine.tick();
    };

    it("stops the real case one time when the setting is on and the gate is open", () => {
      prepare();
      again();
      expect(stops).toEqual([27308]);
      expect(events).toMatchObject([{ outcome: "stopped", match: { pid: 27308, session: "kestrel" } }]);
      expect(engine.reapLog()).toMatchObject([{ pid: 27308, action: "auto-stopped", by: null, result: "ok" }]);
      expect(engine.reapShadow().rows.find((row) => row.pid === 27308)).toMatchObject({ autoAt: T0 + SHADOW_MIN_MS + MIN, verdict: null });
      expect(engine.alerts().active.find((each) => each.id.startsWith("auto-reap:"))?.message).toContain("headroom reap --wrong 27308");
      // The stopped case has no verdict, and the gate stays open. A wrong verdict closes it.
      expect(engine.reapGate()).toMatchObject({ open: true, cases: 2, unread: 0 });
      expect(engine.reapVerdict(27308, "wrong", KESTREL)).toMatchObject({ outcome: "saved", gate: { open: false, wrong: 1 } });
    });

    it.each([
      ["a case is wrong", "wrong", 8 * DAY],
      ["a case has no verdict", null, 8 * DAY],
      ["the log is shorter than 7 days", "right", 6 * DAY],
    ] as const)("stops nothing when %s", (_name, verdict, age) => {
      prepare(verdict, age);
      again();
      expect(engine.reapShadow().rows.map((row) => row.pid)).toContain(27308);
      expect(stops).toEqual([]);
      expect(events).toEqual([]);
    });

    it("stops nothing with the setting off, also with an open gate", () => {
      prepare("right", 8 * DAY, undefined, false);
      expect(engine.reapShadow().rows.map((row) => row.pid)).toContain(27308);
      expect(stops).toEqual([]);
      expect(events).toEqual([]);
    });

    it("never stops a writer, and keeps a process whose standard output is unknown", () => {
      stdout = "file";
      prepare();
      expect(engine.reapShadow().rows.map((row) => row.pid)).toEqual([900]);
      expect(stops).toEqual([]);
      stdout = "unknown";
      prepare();
      again();
      expect(stops).toEqual([]);
      expect(events).toMatchObject([{ outcome: "kept", call: null, reason: expect.stringContaining("can be a writer") }]);
      // The kept case has no verdict, so it closes the gate until somebody reads it.
      expect(engine.reapGate()).toMatchObject({ open: false, unread: 1 });
    });

    it("does not stop a new process with the same ID, or a process with a session below it", () => {
      liveStart = () => T0 + 5_000;
      prepare();
      expect(stops).toEqual([]);
      expect(events).toMatchObject([{ outcome: "kept", reason: expect.stringContaining("new process") }]);
      liveStart = (pid) => list().find((each) => each.pid === pid)?.startedAt;
      extra = [node(300, 27308, "claude.exe", T0 - HOUR)];
      prepare();
      expect(stops).toEqual([]);
      expect(events).toMatchObject([{ outcome: "kept", reason: expect.stringContaining("runs below it") }]);
    });

    it("logs a failed stop, and the case with no verdict closes the gate", () => {
      let tries = 0;
      prepare("right", 8 * DAY, () => {
        tries += 1;
        throw new Error("access denied");
      });
      again();
      expect(tries).toBe(1);
      expect(events).toMatchObject([{ outcome: "failed", reason: "the stop failed: access denied" }]);
      expect(engine.reapLog()).toMatchObject([{ action: "auto-stopped", result: "the stop failed: access denied" }]);
      expect(engine.reapGate()).toMatchObject({ open: false, unread: 1 });
    });

    it("takes a verdict from the session of the process or from a person, and keeps the verdict of a person", () => {
      prepare(null);
      expect(engine.reapVerdict(1, "right", null)).toMatchObject({ outcome: "not-found", row: null });
      expect(engine.reapVerdict(27308, "right", OTTER)).toMatchObject({ outcome: "not-yours", message: expect.stringContaining("not to the session otter") });
      expect(engine.reapVerdict(27308, "right", KESTREL)).toMatchObject({ outcome: "saved", row: { verdict: "right", verdictBy: "kestrel" }, gate: { open: false, unread: 1 } });
      expect(engine.reapVerdict(900, "wrong", null)).toMatchObject({ outcome: "saved", row: { verdict: "wrong", verdictBy: null }, gate: { open: false, wrong: 1 } });
      expect(engine.reapVerdict(900, "right", KESTREL).outcome).toBe("not-yours");
      expect(engine.reapVerdict(900, "right", null)).toMatchObject({ outcome: "saved", gate: { open: true, right: 2 } });
    });
  });

  it("does not stop the process of another session: it records a request and shows an alert until the process ends", () => {
    const result = engine.reap(27308, OTTER);
    expect(result).toMatchObject({ pid: 27308, outcome: "asked" });
    expect(result.notice).toContain("The session otter asks the session kestrel to stop it with: headroom reap 27308");
    expect(stops).toEqual([]);
    expect(engine.reapLog()).toMatchObject([{ pid: 27308, action: "asked", session: "kestrel", sessionId: "6f1c-kestrel", by: "otter", byId: "9a2d-otter", privateMb: 1536 }]);
    expect(engine.alerts().active.find((each) => each.kind === "reap")).toMatchObject({ id: `reap:27308:${T0 - 3.5 * HOUR}`, pid: 27308, mb: 1536, severity: "warning" });
    // A caller with no session gets no stop either.
    expect(engine.reap(27308, null).outcome).toBe("asked");
    expect(stops).toEqual([]);
    // The process ends: the alert ends.
    grep = null;
    now += 10_000;
    engine.tick();
    expect(engine.alerts().active.some((each) => each.kind === "reap")).toBe(false);
    expect(engine.alerts().ended.some((each) => each.kind === "reap")).toBe(true);
  });

  it("records a process of a session that ended as a process that needs the owner of the machine", () => {
    kestrelRuns = false;
    now += 10_000;
    engine.tick();
    const result = engine.reap(27308, OTTER);
    expect(result.outcome).toBe("needs-owner");
    expect(result.message).toContain("needs the owner of the machine");
    expect(stops).toEqual([]);
    expect(engine.reapLog()[0]).toMatchObject({ action: "needs-owner", by: "otter" });
  });

  it("stops a process of the session that asks, and logs the stop", () => {
    const result = engine.reap(27308, KESTREL);
    expect(result).toMatchObject({ outcome: "stopped", notice: null });
    expect(stops).toEqual([27308]);
    expect(engine.reapLog()).toMatchObject([{ pid: 27308, action: "stopped", by: "kestrel", result: "ok" }]);
  });

  it("stops the process through one handle: a start that changes after the check gives no stop", () => {
    const steps: string[] = [];
    let heldStart: number | undefined = T0 - 3.5 * HOUR;
    let ends = false;
    const holdProcess = (pid: number) => {
      steps.push(`open ${pid}`);
      return {
        start: () => (steps.push("start"), heldStart),
        stop: () => (steps.push("stop"), !ends),
        close: () => void steps.push("close"),
      };
    };
    engine.close();
    now = T0;
    shell = true;
    // No fake of the stop: the engine uses the handle of the sampler.
    engine = new Engine({ sampler: { ...makeSampler(), holdProcess }, store: new Store(":memory:"), now: () => now, sessionsDir: sessions });
    engine.tick();
    shell = false;
    now += 10_000;
    engine.tick();
    // The first check sees the start of the orphan. Then the orphan ends, and a new process gets its ID.
    heldStart = T0 + 15_000;
    expect(engine.reap(27308, KESTREL)).toMatchObject({ outcome: "ended" });
    heldStart = undefined;
    expect(engine.reap(27308, KESTREL)).toMatchObject({ outcome: "ended" });
    expect(steps).toEqual(["open 27308", "start", "close", "open 27308", "start", "close"]);
    heldStart = T0 - 3.5 * HOUR;
    ends = true;
    expect(engine.reap(27308, KESTREL)).toMatchObject({ outcome: "ended" });
    expect(engine.reapLog()).toEqual([]);
    ends = false;
    steps.length = 0;
    expect(engine.reap(27308, KESTREL)).toMatchObject({ outcome: "stopped" });
    expect(steps).toEqual(["open 27308", "start", "stop", "close"]);
  });

  describe("a request over TCP", () => {
    const CONNECTION = { localPort: 4310, remotePort: 50_100 };

    /** This function makes a sampler whose table has one client row: the process `pid` holds the connection of the request. */
    const withPeer = (pid: number): Sampler => ({
      ...makeSampler(),
      tcpEndpoints: () => [{ localAddress: "127.0.0.1", localPort: CONNECTION.remotePort, remoteAddress: "127.0.0.1", remotePort: CONNECTION.localPort, state: "established", pid }],
    });

    beforeEach(() => {
      extra = [node(300, 100, "node.exe", T0 + 1000), node(310, 110, "node.exe", T0 + 1000), node(320, 4, "node.exe", T0 + 1000)];
    });

    it("stops a process of the session that the connection proves, also when the request names no session", () => {
      restart(withPeer(300));
      expect(engine.reapFrom(27308, KESTREL, CONNECTION).outcome).toBe("stopped");
      expect(engine.reapFrom(27308, null, CONNECTION).outcome).toBe("stopped");
      expect(stops).toEqual([27308, 27308]);
      expect(engine.reapLog()[0]).toMatchObject({ action: "stopped", by: "kestrel", byId: "6f1c-kestrel" });
    });

    it("refuses a request that names another session, and records nothing", () => {
      restart(withPeer(310));
      const result = engine.reapFrom(27308, KESTREL, CONNECTION);
      expect(result).toMatchObject({ outcome: "wrong-caller", notice: null });
      expect(result.message).toContain("names the session kestrel, but the session otter sent it");
      expect(stops).toEqual([]);
      expect(engine.reapLog()).toEqual([]);
    });

    it("stops nothing without a proof of the caller, and the log does not name the caller of a request", () => {
      // The process 320 has no session above it.
      restart(withPeer(320));
      expect(engine.reapFrom(27308, KESTREL, CONNECTION)).toMatchObject({ outcome: "not-proven", message: expect.stringContaining("no session runs above the process node.exe (pid 320)") });
      expect(engine.reapFrom(27308, OTTER, CONNECTION).outcome).toBe("asked");
      expect(engine.reapLog()).toMatchObject([{ action: "asked", by: null, byId: null }]);
      // A call with no connection, and a computer with no read of the TCP processes.
      expect(engine.reapFrom(27308, KESTREL, undefined).outcome).toBe("not-proven");
      restart();
      expect(engine.reapFrom(27308, KESTREL, CONNECTION).outcome).toBe("not-proven");
      expect(stops).toEqual([]);
    });
  });

  it("does not stop a new process with a reused ID: the start decides, and the new process is no orphan", () => {
    // A new process took the ID after the last read. The live start differs from the start of the orphan.
    liveStart = () => T0 + 15_000;
    expect(engine.reap(27308, KESTREL)).toMatchObject({ outcome: "ended" });
    expect(stops).toEqual([]);
    // At the next read, the new process has a live parent: the session otter. It is no orphan.
    grep = node(27308, 110, "grep.exe", T0 + 15_000, 1536);
    liveStart = (pid) => list().find((each) => each.pid === pid)?.startedAt;
    now += 10_000;
    engine.tick();
    expect(engine.reapList()).toEqual([]);
    expect(engine.reap(27308, KESTREL)).toMatchObject({ outcome: "not-orphan" });
    expect(engine.reap(27308, OTTER)).toMatchObject({ outcome: "not-orphan" });
    expect(stops).toEqual([]);
    expect(engine.reap(4242, KESTREL)).toMatchObject({ outcome: "not-found" });
    expect(engine.reap(100, KESTREL)).toMatchObject({ outcome: "session" });
    expect(engine.reapLog()).toEqual([]);
  });

  it("does not take a process whose ID a session file of an earlier boot names for a session (H205)", () => {
    // The case of 2026-11-18: the file of the organizer survived a crash, and after the boot XboxService.exe got its ID.
    const fileStart = T0 - 10 * HOUR;
    const procStart = String((BigInt(fileStart) + 11_644_473_600_000n) * 10_000n);
    writeFileSync(join(sessions, "7004.json"), JSON.stringify({ pid: 7004, name: "organizer", sessionId: "c1-organizer", procStart, pidDomain: "win32:host" }));
    extra = [node(7004, 4, "XboxService.exe", T0 - HOUR)];
    restart();
    expect(engine.status().sessions.map((session) => session.name)).not.toContain("organizer");
    expect(engine.status().owners.map((owner) => owner.owner)).not.toContain("session:organizer");
    expect(engine.reap(7004, KESTREL).outcome).not.toBe("session");
    // The same file with the start of the live process is a session.
    extra = [node(7004, 4, "claude.exe", fileStart)];
    restart();
    expect(engine.status().sessions.map((session) => session.name)).toContain("organizer");
    expect(engine.reap(7004, KESTREL)).toMatchObject({ outcome: "session" });
  });

  it("stops nothing when the sampler cannot read the start of a live process", () => {
    restart(makeSampler(false));
    expect(engine.reap(27308, KESTREL)).toMatchObject({ outcome: "ended" });
    expect(stops).toEqual([]);
    expect(engine.reapLog()).toEqual([]);
  });

  it("stops nothing when the live start is unknown", () => {
    liveStart = () => undefined;
    expect(engine.reap(27308, KESTREL)).toMatchObject({ outcome: "ended" });
    expect(stops).toEqual([]);
  });

  it("stops nothing when the read has no start of the process", () => {
    // The read gives no start of grep.exe, but the live process has one. No known start can prove that it is the same process.
    grep = { pid: 27308, ppid: 200, name: "grep.exe", privateMb: 1536, workingMb: 1536 };
    liveStart = (pid) => (pid === 27308 ? T0 - 3.5 * HOUR : list().find((each) => each.pid === pid)?.startedAt);
    restart();
    expect(engine.reapList().map((each) => each.pid)).toEqual([27308]);
    expect(engine.reap(27308, KESTREL)).toMatchObject({ outcome: "ended" });
    expect(stops).toEqual([]);
  });

  it("writes a failed stop to the reap log", () => {
    restart(undefined, () => {
      throw new Error("access denied");
    });
    const result = engine.reap(27308, KESTREL);
    expect(result).toMatchObject({ outcome: "failed", notice: null });
    expect(result.message).toContain("access denied");
    expect(engine.reapLog()).toMatchObject([{ pid: 27308, action: "stopped", by: "kestrel", result: "failed: access denied" }]);
  });

  it("does not stop for a caller whose session no longer runs", () => {
    kestrelRuns = false;
    now += 10_000;
    engine.tick();
    expect(engine.reap(27308, KESTREL)).toMatchObject({ outcome: "needs-owner" });
    expect(stops).toEqual([]);
  });

  it("does not stop an orphan of an ended session for a new session with the same name", () => {
    // A session file of an older version has no ID, so the record of grep.exe has the session name only.
    writeFileSync(join(sessions, "kestrel.json"), JSON.stringify({ pid: 100, name: "kestrel" }));
    restart();
    expect(engine.reapList()).toMatchObject([{ pid: 27308, session: "kestrel", sessionId: null }]);
    // The session kestrel ends. A new session with the same name and a new ID starts.
    kestrelRuns = false;
    restarted = true;
    writeFileSync(join(sessions, "kestrel.json"), JSON.stringify({ pid: 120, name: "kestrel", sessionId: "7e3a-kestrel" }));
    now += 10_000;
    engine.tick();
    expect(engine.reap(27308, { name: "kestrel", id: "7e3a-kestrel" })).toMatchObject({ outcome: "needs-owner" });
    expect(stops).toEqual([]);
  });

  it("does not stop the process of a session when its session file is not readable at one read", () => {
    // The terminal of the session kestrel ends, so the process of the session is an orphan.
    terminal = false;
    now += 10_000;
    engine.tick();
    expect(engine.reapList()).toEqual([expect.objectContaining({ pid: 27308 })]);
    // Claude Code writes the session file again, and the read finds half of it.
    writeFileSync(join(sessions, "kestrel.json"), "{");
    now += 10_000;
    engine.tick();
    expect(engine.reapList().map((each) => each.pid)).toEqual([27308]);
    expect(engine.reap(100, KESTREL)).toMatchObject({ outcome: "session" });
    expect(engine.reap(100, OTTER)).toMatchObject({ outcome: "session" });
    expect(stops).toEqual([]);
    expect(engine.reapLog()).toEqual([]);
  });

  it("does not stop a session that runs as node when its session file is not readable at one read", () => {
    kestrelName = "node";
    restart();
    terminal = false;
    now += 10_000;
    engine.tick();
    writeFileSync(join(sessions, "kestrel.json"), "{");
    now += 10_000;
    engine.tick();
    expect(engine.reapList().map((each) => each.pid)).toEqual([27308]);
    expect(engine.reap(100, KESTREL)).toMatchObject({ outcome: "session" });
    expect(stops).toEqual([]);
  });

  it("does not stop a process named claude", () => {
    // A claude.exe that a shell of the session started. Its shell ended.
    extra = [node(27900, 200, "claude.exe", T0 - 2 * HOUR, 300)];
    restart();
    expect(engine.reapList().map((each) => each.pid)).toEqual([27308]);
    expect(engine.reap(27900, KESTREL)).toMatchObject({ outcome: "session" });
    expect(stops).toEqual([]);
  });

  it("does not list or stop a process with a session below it, for example a terminal whose parent ended", () => {
    // The terminal 70 lost its parent. A session runs in one of its consoles.
    extra = [node(70, 4343, "WindowsTerminal.exe", T0 - 6 * HOUR, 900), node(71, 70, "claude.exe", T0 - 5 * HOUR, 300)];
    restart();
    expect(engine.reapList(true).map((each) => each.pid)).not.toContain(70);
    const result = engine.reap(70, KESTREL);
    expect(result).toMatchObject({ outcome: "session", process: null });
    expect(result.message).toContain("A session runs below WindowsTerminal.exe (pid 70)");
    // When the session ends, the terminal is an orphan like others, and the rules of the record decide.
    extra = [node(70, 4343, "WindowsTerminal.exe", T0 - 6 * HOUR, 900)];
    now += 10_000;
    engine.tick();
    expect(engine.reap(70, KESTREL).outcome).not.toBe("session");
    expect(stops).toEqual([]);
  });

  it("does not list or stop the client of an active lease of headroom run", () => {
    // A client of headroom run --detach whose shell ended. The lease ends when its process ends, so the test uses a live
    // process ID: the parent of this test process.
    extra = [node(process.ppid, 200, "node.exe", T0 - 2 * HOUR, 700)];
    restart();
    expect(engine.reapList().map((each) => each.pid)).toEqual([27308, process.ppid]);
    engine.request({ holder: "kestrel", job: "pnpm test", amounts: { memory: 100 }, pid: process.ppid });
    expect(engine.reapList().map((each) => each.pid)).toEqual([27308]);
    expect(engine.reap(process.ppid, KESTREL)).toMatchObject({ outcome: "headroom" });
    expect(stops).toEqual([]);
    expect(engine.reapLog()).toEqual([]);
  });

  it("does not list or stop the daemon", () => {
    // The daemon is this test process. Its parent ended, so it is an orphan of the session kestrel.
    extra = [node(process.pid, 200, "node.exe", T0 - 2 * HOUR, 400)];
    restart();
    expect(engine.reapList().map((each) => each.pid)).toEqual([27308]);
    expect(engine.reap(process.pid, KESTREL)).toMatchObject({ outcome: "headroom" });
    expect(stops).toEqual([]);
  });

  it("keeps the caveat of the writer test when the read of a standard output fails", () => {
    // The sampler has the read, but the read of the link of grep.exe fails: the process belongs to another user.
    restart({ ...makeSampler(), stdoutKind: () => "unknown" });
    now = T0 + SHADOW_MIN_MS + MIN;
    engine.tick();
    expect(engine.reapShadow()).toMatchObject({ stdoutKnown: false, rows: [{ pid: 27308, stdout: "unknown" }] });
  });

  it("starts a new period above the line in the shadow log after a read below the line", () => {
    now = T0 + SHADOW_MIN_MS + MIN;
    engine.tick();
    expect(engine.reapShadow().rows).toMatchObject([{ pid: 27308, aboveSince: T0 }]);
    // grep.exe goes below the line for one read, then above it again.
    grep = node(27308, 200, "grep.exe", T0 - 3.5 * HOUR, 100);
    now += 10_000;
    engine.tick();
    grep = node(27308, 200, "grep.exe", T0 - 3.5 * HOUR, 1536);
    now += 10_000;
    engine.tick();
    const again = now;
    now += SHADOW_MIN_MS + MIN;
    engine.tick();
    expect(engine.reapShadow().rows).toMatchObject([{ pid: 27308, aboveSince: again, samples: 2 }]);
  });

  it("gives a reap request to the session of the process one time, while the process runs", () => {
    const id = "6f1c-kestrel";
    expect(engine.reapRequestNotice(id)).toBeNull();
    expect(engine.reap(27308, OTTER).outcome).toBe("asked");
    // The session that asked gets no notice.
    expect(engine.reapRequestNotice("9a2d-otter")).toBeNull();
    const notice = engine.reapRequestNotice(id);
    expect(notice).toContain("headroom: grep.exe (pid 27308) holds");
    expect(notice).toContain("The session otter asks the session kestrel to stop it with: headroom reap 27308");
    expect(notice).toContain("Stop it only when you do not use it.");
    expect(engine.reapRequestNotice(id)).toBeNull();
  });

  it("gives no notice of a reap request after the end of the process", () => {
    expect(engine.reap(27308, OTTER).outcome).toBe("asked");
    grep = null;
    now += 10_000;
    engine.tick();
    expect(engine.reapRequestNotice("6f1c-kestrel")).toBeNull();
  });

  it("shows the alert of a reap request again after a restart of the daemon, until the process ends", () => {
    const file = join(dir, "headroom.db");
    restart(undefined, undefined, new Store(file));
    expect(engine.reap(27308, OTTER).outcome).toBe("asked");
    const at = now;
    restart(undefined, undefined, new Store(file));
    const alert = engine.alerts().active.find((each) => each.kind === "reap");
    expect(alert).toMatchObject({ id: `reap:27308:${T0 - 3.5 * HOUR}`, since: at, pid: 27308, mb: 1536, severity: "warning" });
    expect(alert?.message).toContain("The session otter asks the session kestrel to stop it with: headroom reap 27308");
    // The process ends: the alert ends.
    grep = null;
    now += 10_000;
    engine.tick();
    expect(engine.alerts().active.some((each) => each.kind === "reap")).toBe(false);
  });

  it("reads the reap requests again after a failed read of the store, and reports the failures", () => {
    const file = join(dir, "headroom.db");
    restart(undefined, undefined, new Store(file));
    expect(engine.reap(27308, OTTER).outcome).toBe("asked");
    engine.close();
    const store = new Store(file);
    const read = store.reapRequests.bind(store);
    let failures = 2;
    store.reapRequests = (since) => {
      if (failures-- > 0) throw new Error("the database is locked");
      return read(since);
    };
    now += 10_000;
    engine = new Engine({ sampler: makeSampler(), store, now: () => now, sessionsDir: sessions, stopProcess: () => undefined });
    const faults: [string, boolean][] = [];
    engine.onFault((fault) => faults.push([fault.operation, fault.repeat]));
    const shown = (): boolean => engine.alerts().active.some((each) => each.kind === "reap");
    for (const active of [false, false, true]) {
      // A failed read does not stop the tick: the owners of this read are there.
      engine.tick();
      expect(engine.status().owners.length).toBeGreaterThan(0);
      expect(shown()).toBe(active);
      now += 10_000;
    }
    expect(faults).toEqual([["reap.replay", false], ["reap.replay", true]]);
  });

  it("gives no session to the tree of wininit.exe below a new process with no start, and stops none of it (H212)", () => {
    // The case of 2026-11-19: the parent of wininit.exe ended at the boot. A new process of the session otter got its ID
    // between the read of the starts and the read of the list, so the read has no start of it.
    const boot = T0 - 10 * HOUR;
    const reused: ProcessInfo = { pid: 1604, ppid: 110, name: "node.exe", privateMb: 10, workingMb: 10 };
    const windows = [node(1832, 1604, "wininit.exe", boot), node(1900, 1832, "services.exe", boot + 1000), node(2200, 1900, "svchost.exe", boot + 2000, 900)];
    extra = [reused, ...windows];
    restart();
    expect(engine.status().owners.find((each) => each.owner === "session:otter")).toMatchObject({ processes: 2 });
    // The new process ends. The tree of wininit.exe is an orphan with its plain owner.
    extra = windows;
    now += 10_000;
    engine.tick();
    expect(engine.status().owners.some((each) => each.owner === "session:otter (orphan)")).toBe(false);
    expect(engine.reap(1832, OTTER)).toMatchObject({ outcome: "needs-owner" });
    expect(stops).toEqual([]);
  });

  it("heals the false records of the tree of wininit.exe at the first read, so the session of the records stops none of it (H212)", () => {
    const boot = T0 - 10 * HOUR;
    extra = [node(1832, 1604, "wininit.exe", boot), node(1900, 1832, "services.exe", boot + 1000), node(2200, 1900, "svchost.exe", boot + 2000, 900)];
    // The records that the false read wrote: the session otter for each process of the tree.
    const wrong = (pid: number, created: number, ppid: number, parentCreated: number): ProcessRecord => ({
      pid, created, ppid, parentCreated, owner: "session:otter", session: "otter", sessionId: "9a2d-otter", command: null, firstSeen: boot,
    });
    const store = new Store(":memory:");
    store.saveProcessOwners({ save: [wrong(1832, boot, 1604, 0), wrong(1900, boot + 1000, 1832, boot), wrong(2200, boot + 2000, 1900, boot + 1000)], ended: [] });
    restart(undefined, undefined, store);
    expect(engine.status().owners.some((each) => each.owner === "session:otter (orphan)")).toBe(false);
    const rows = store.processOwners().filter((row) => [1832, 1900, 2200].includes(row.pid)).sort((a, b) => a.pid - b.pid);
    expect(rows.map(({ pid, owner, session, sessionId }) => ({ pid, owner, session, sessionId }))).toEqual([
      { pid: 1832, owner: "other", session: null, sessionId: null },
      { pid: 1900, owner: "other", session: null, sessionId: null },
      { pid: 2200, owner: "system", session: null, sessionId: null },
    ]);
    expect(engine.reap(1832, OTTER)).toMatchObject({ outcome: "needs-owner" });
    expect(stops).toEqual([]);
  });

  it("gives no case for a service, a program of Windows or a known user app, and tells the reason of each", () => {
    // The case of 2026-11-19: the recorded parent of OneDrive.Sync.Service started 1.6 s before it.
    const start = T0 - 3.5 * HOUR;
    const drive = node(40692, 200, "OneDrive.Sync.Service.exe", start, 63);
    extra = [drive, node(500, 200, "Agent.exe", start, 40), node(501, 200, "RuntimeBroker.exe", start, 30), node(502, 200, "tool.exe", start, 20), node(503, 200, "hidden.exe", start, 10)];
    const images = {
      27308: "C:\\Program Files\\Git\\usr\\bin\\grep.exe",
      40692: "C:\\Program Files\\Microsoft OneDrive\\25.1\\OneDrive.Sync.Service.exe",
      500: "C:\\Program Files\\Vendor\\Agent.exe",
      501: "C:\\WINDOWS\\System32\\RuntimeBroker.exe",
      502: "D:\\work\\kestrel\\tool.exe",
    };
    restart(withImages(images, ["c:\\program files\\vendor\\agent.exe"]));
    expect(engine.reapList(true).map((each) => each.pid)).toEqual([27308, 502]);
    expect(engine.reapView().refusals.map((each) => [each.pid, each.kept.class, each.session])).toEqual([
      [40692, "user-app", "kestrel"],
      [500, "service", "kestrel"],
      [501, "system", "kestrel"],
      [503, "unreadable", "kestrel"],
    ]);
    // The session keeps the owner for the memory view.
    expect(engine.status().owners.find((each) => each.owner === "session:kestrel (orphan)")?.processes).toBe(6);
    const result = engine.reap(40692, KESTREL);
    expect(result).toMatchObject({ outcome: "kept", kept: { class: "user-app" }, notice: null });
    expect(result.message).toBe("headroom reap does not stop OneDrive.Sync.Service.exe (pid 40692): it is a program of OneDrive, a known user app.");
    for (const pid of [500, 501, 503]) expect(engine.reap(pid, KESTREL).outcome).toBe("kept");
    expect(stops).toEqual([]);
    expect(engine.reapLog()).toEqual([]);
    // A program of the session still gets its stop.
    expect(engine.reap(502, KESTREL).outcome).toBe("stopped");
    expect(stops).toEqual([502]);
  });

  it("keeps a program of Windows out of the shadow log", () => {
    restart(withImages({ 27308: "C:\\Windows\\System32\\findstr.exe" }));
    now = T0 + SHADOW_MIN_MS + MIN;
    engine.tick();
    expect(engine.reapShadow().rows).toEqual([]);
  });

  it("reads the services one time in 10 minutes, and keeps the last list after a failed read", () => {
    let reads = 0;
    let fails = false;
    const image = "C:\\Program Files\\Vendor\\grep.exe";
    const servicePrograms = (): string[] => {
      reads += 1;
      if (fails) throw new Error("the Service Control Manager refused");
      return [image];
    };
    restart({ ...withImages({ 27308: image }), servicePrograms });
    expect(engine.reapList()).toEqual([]);
    engine.reapList();
    expect(reads).toBe(1);
    fails = true;
    now += 11 * MIN;
    expect(engine.reap(27308, KESTREL)).toMatchObject({ outcome: "kept", kept: { class: "service" } });
    expect(reads).toBe(2);
  });
});
