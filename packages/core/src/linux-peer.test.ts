import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, connect, type AddressInfo, type Server, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { random } from "@mark1russell7/rigor-generators";
import { afterEach, describe, expect, it } from "vitest";
import { parseBootTime } from "./linux-clock.ts";
import { linuxProgramPath, linuxSampler, linuxTcpEndpoints, parseSocketInode, parseStat, socketHolders, type ProcFiles } from "./linux.ts";
import { parseProcTcpEndpoints } from "./network.ts";
import { readSessions } from "./owners.ts";
import { isClaudeProgram, PeerError, PeerResolver, type Peer } from "./peer.ts";
import type { ProcessLink, SessionInfo } from "./types.ts";

/** One process of the fake `/proc`: the text of its `stat`, the links of its folder `fd`, and the target of its link `exe`. */
interface ProcEntry {
  readonly stat: string;
  readonly fd: Record<string, string> | null;
  readonly exe?: string;
}

/** The fixture of `/proc` (H272): the real text of `/proc/net/tcp` and `tcp6` of a Debian computer, with added rows. */
const FIXTURE = join(import.meta.dirname, "fixtures", "proc-net");
const TCP = readFileSync(join(FIXTURE, "tcp"), "utf8");
const TCP6 = readFileSync(join(FIXTURE, "tcp6"), "utf8");
const PROCESSES = (JSON.parse(readFileSync(join(FIXTURE, "processes.json"), "utf8")) as { processes: Record<string, ProcEntry> }).processes;

/** The text of `/proc/stat` of the fake. The computer started at the epoch, so a start is 10 ms for each clock tick. */
const PROC_STAT = "cpu  1 2 3 4\nbtime 0\nprocesses 4242\n";

/** The ports of the fixture. The site listens on 33119 (IPv4), 44483 (`::1`) and 39963 (`::`, with IPv4 mapped into IPv6). */
const SITE4 = 33_119;
const SITE6 = 44_483;
const SITE_DUAL = 39_963;

/** An error with a code, as `readdirSync` and `readlinkSync` give it. */
function fsError(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

/** A fake `/proc` with the processes of a test. A test can change them, also during a read. */
interface FakeProc extends ProcFiles {
  /** The paths of the reads of files and folders, in sequence. The reads of links are not in the list. */
  readonly reads: string[];
  /** The processes of the fake, by process ID. A test can change this map. */
  readonly processes: Map<string, ProcEntry>;
  /** This function runs before each read of a file, a folder or a link. Its argument is the count of the reads before it. */
  beforeRead?: (path: string, step: number) => void;
}

/**
 * This function makes a fake `/proc` from the fixture. A folder `fd` of null refuses the read, as for a process of another
 * user. `change` replaces processes of the fixture, and a value `null` removes a process. The link `exe` of a process with
 * no `exe` refuses the read, as for a kernel thread.
 */
function fixtureFiles(options: { readonly tcp6?: boolean; readonly change?: Readonly<Record<string, ProcEntry | null>> } = {}): FakeProc {
  const processes = new Map(Object.entries(PROCESSES));
  for (const [pid, entry] of Object.entries(options.change ?? {})) {
    if (entry === null) processes.delete(pid);
    else processes.set(pid, entry);
  }
  let step = 0;
  const fake: FakeProc = {
    reads: [],
    processes,
    readFile: (path) => {
      fake.beforeRead?.(path, step++);
      fake.reads.push(path);
      if (path === "/proc/net/tcp") return TCP;
      if (path === "/proc/net/tcp6" && options.tcp6 !== false) return TCP6;
      if (path === "/proc/stat") return PROC_STAT;
      const match = /^\/proc\/(\d+)\/stat$/.exec(path);
      const entry = match?.[1] === undefined ? undefined : processes.get(match[1]);
      if (entry === undefined) throw fsError("ENOENT", path);
      return entry.stat;
    },
    readdir: (path) => {
      fake.beforeRead?.(path, step++);
      fake.reads.push(path);
      if (path === "/proc") return ["net", "self", "stat", ...processes.keys()];
      const match = /^\/proc\/(\d+)\/fd$/.exec(path);
      const entry = match?.[1] === undefined ? undefined : processes.get(match[1]);
      if (entry === undefined) throw fsError("ENOENT", path);
      if (entry.fd === null) throw fsError("EACCES", path);
      return Object.keys(entry.fd);
    },
    readlink: (path) => {
      fake.beforeRead?.(path, step++);
      const exe = /^\/proc\/(\d+)\/exe$/.exec(path);
      if (exe?.[1] !== undefined) {
        const target = processes.get(exe[1])?.exe;
        if (target === undefined) throw fsError("ENOENT", path);
        return target;
      }
      const match = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(path);
      const link = match?.[1] === undefined || match[2] === undefined ? undefined : processes.get(match[1])?.fd?.[match[2]];
      if (link === undefined) throw fsError("ENOENT", path);
      return link;
    },
  };
  return fake;
}

/** This function reads the start of a live process from the fake, as `processStart()` of the sampler reads it from `/proc`. */
function fakeStart(files: ProcFiles, pid: number): number | undefined {
  try {
    const bootAt = parseBootTime(files.readFile("/proc/stat"));
    const text = files.readFile(`/proc/${pid}/stat`);
    const stat = parseStat(text);
    const state = text.slice(text.lastIndexOf(")") + 2).split(" ")[0];
    if (bootAt === undefined || stat?.startTicks === undefined || state === "Z" || state === "X") return undefined;
    return bootAt + stat.startTicks * 10;
  } catch {
    return undefined;
  }
}

/** This function reads the processes of the fake, as `processes()` of the sampler reads them from `/proc`. */
function fakeTree(files: ProcFiles): ProcessLink[] {
  return files.readdir("/proc").flatMap((dir) => {
    if (!/^\d+$/.test(dir)) return [];
    try {
      const stat = parseStat(files.readFile(`/proc/${dir}/stat`));
      return stat === null ? [] : [{ pid: Number(dir), ppid: stat.ppid, name: stat.name, startedAt: stat.startTicks === undefined ? undefined : stat.startTicks * 10 }];
    } catch {
      return [];
    }
  });
}

/** This function gives the text of `/proc/<pid>/stat` with a name, a parent, a start in clock ticks and a state. */
function statLine(pid: number, name: string, ppid: number, startTicks: number, state = "S"): string {
  return `${pid} (${name}) ${state} ${ppid} ${pid} ${pid} 0 -1 4194304 0 0 0 0 100 200 0 0 20 0 1 0 ${startTicks} 1000 200`;
}

/** The processes of the fixture, from the text of `/proc/<pid>/stat`. One clock tick is 10 ms. */
const TREE: ProcessLink[] = Object.entries(PROCESSES).flatMap(([pid, entry]) => {
  const stat = parseStat(entry.stat);
  return stat === null ? [] : [{ pid: Number(pid), ppid: stat.ppid, name: stat.name, startedAt: stat.startTicks === undefined ? undefined : stat.startTicks * 10 }];
});

const SESSION: SessionInfo = { pid: 1500, name: "relay", sessionId: "5d0c4e2a-1111-4c42-a6bd-7d856e31cc16", status: "busy", cwd: null };

/** This function makes a resolver on the fixture: its TCP rows, its processes and the session of `claude` (1500). */
function fixtureResolver(files: ProcFiles = fixtureFiles()): PeerResolver {
  const starts = new Map(TREE.map((info) => [info.pid, info.startedAt]));
  return new PeerResolver({
    tcpEndpoints: (localPort, remotePort) => linuxTcpEndpoints(localPort, remotePort, "/proc", files),
    processes: () => TREE,
    freshProcesses: () => TREE,
    processStart: (pid) => starts.get(pid),
    programPath: (pid) => linuxProgramPath(pid, "/proc", files),
    sessions: () => [SESSION],
    freshSessions: () => [SESSION],
    roles: () => [{ id: "relay", status: "active", sessionId: SESSION.sessionId, sessionName: "relay" }],
  });
}

/** The session of a second Claude Code process (1700). A wrong answer names this session. */
const OTHER: SessionInfo = { pid: 1700, name: "other", sessionId: "0b7e9d4c-3333-4c42-a6bd-7d856e31cc16", status: "busy", cwd: null };

/**
 * This function makes a resolver that reads each fact from the fake `/proc` at the time of the call (H273): the TCP rows,
 * the live starts, the fresh read of the processes and the paths of the programs. The snapshot is the fixture before
 * the test changes it. Without `snapshot`, the snapshot is empty, so each walk uses a fresh read.
 */
function liveFixtureResolver(files: FakeProc, options: { readonly snapshot?: boolean; readonly afterTcp?: () => void } = {}): PeerResolver {
  const snapshot = options.snapshot === false ? [] : TREE;
  return new PeerResolver({
    tcpEndpoints: (localPort, remotePort) => {
      const rows = linuxTcpEndpoints(localPort, remotePort, "/proc", files);
      options.afterTcp?.();
      return rows;
    },
    processes: () => snapshot,
    freshProcesses: () => fakeTree(files),
    processStart: (pid) => fakeStart(files, pid),
    programPath: (pid) => linuxProgramPath(pid, "/proc", files),
    sessions: () => [SESSION, OTHER],
    freshSessions: () => [SESSION, OTHER],
    roles: () => [
      { id: "relay", status: "active", sessionId: SESSION.sessionId, sessionName: "relay" },
      { id: "other", status: "active", sessionId: OTHER.sessionId, sessionName: "other" },
    ],
  });
}

/**
 * This function gives the process 2001 to a new process (H273). The new process starts at the clock tick 200000, below the
 * Claude Code process 1700 of the session `other`. It does not hold the socket 43470 of the old process.
 */
function reuse2001(files: FakeProc): void {
  files.processes.set("1700", { stat: statLine(1700, "claude", 1, 150_000), fd: { "0": "/dev/pts/1" } });
  files.processes.set("2001", { stat: statLine(2001, "node-MainThread", 1700, 200_000), fd: { "3": "pipe:[50000]" } });
}

/** The answer for the connection of 2001 (the port 51734 to the site on 33119) before a change of the fake. */
const ANSWER_2001: Peer = { pid: 2001, exe: "node-MainThread", via: [2001, 1600, 1500], sessionId: SESSION.sessionId, session: "relay", role: "relay" };

/** This function gives the code of a `PeerError`, or the text of another error. */
function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof PeerError ? error.code : String(error);
  }
  return "no error";
}

describe("the rows of one connection in /proc/net/tcp and tcp6 (H272)", () => {
  it("reads the client row of an IPv4 connection with its two addresses, its state and its inode", () => {
    expect(parseProcTcpEndpoints(TCP, 51_734, SITE4)).toEqual([
      { localAddress: "127.0.0.1", localPort: 51_734, remoteAddress: "127.0.0.1", remotePort: SITE4, state: "established", inode: 43_470 },
    ]);
    // The row of the site has the two ports in the other sequence.
    expect(parseProcTcpEndpoints(TCP, SITE4, 51_734)).toEqual([
      { localAddress: "127.0.0.1", localPort: SITE4, remoteAddress: "127.0.0.1", remotePort: 51_734, state: "established", inode: 43_471 },
    ]);
  });

  it("reads IPv6, IPv4 mapped into IPv6, a row in TIME_WAIT with no inode, and an address that is not loopback", () => {
    expect(parseProcTcpEndpoints(TCP6, 34_552, SITE6)).toEqual([{ localAddress: "::1", localPort: 34_552, remoteAddress: "::1", remotePort: SITE6, state: "established", inode: 43_472 }]);
    expect(parseProcTcpEndpoints(TCP6, SITE_DUAL, 34_774)).toEqual([
      { localAddress: "::ffff:7f00:1", localPort: SITE_DUAL, remoteAddress: "::ffff:7f00:1", remotePort: 34_774, state: "established", inode: 43_475 },
    ]);
    expect(parseProcTcpEndpoints(TCP, 51_900, SITE4)).toEqual([{ localAddress: "127.0.0.1", localPort: 51_900, remoteAddress: "127.0.0.1", remotePort: SITE4, state: "time-wait", inode: 0 }]);
    expect(parseProcTcpEndpoints(TCP, 51_800, SITE4)).toEqual([
      { localAddress: "192.0.2.10", localPort: 51_800, remoteAddress: "192.0.2.20", remotePort: SITE4, state: "established", inode: 43_480 },
    ]);
  });

  it("makes no row from a line of a different form, or from a port that no row has", () => {
    const bad = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:CA16 0100007F:815F 01 00000000:00000000 00:00000000 00000000  1000        0 x12 2",
      "   1: 0100007F:CA16 0100007F:815F 01",
      "   2: 0100007G:CA16 0100007F:815F 01 00000000:00000000 00:00000000 00000000  1000        0 12 2",
      "   3: 0100007F:CA1 0100007F:815F 01 00000000:00000000 00:00000000 00000000  1000        0 12 2",
      "",
    ].join("\n");
    expect(parseProcTcpEndpoints(bad, 51_734, SITE4)).toEqual([]);
    expect(parseProcTcpEndpoints(TCP, 1, 2)).toEqual([]);
    expect(parseProcTcpEndpoints("", 51_734, SITE4)).toEqual([]);
  });
});

describe("the processes of a socket from /proc/<pid>/fd (H272)", () => {
  it("reads the inode of a socket link, and no inode of another link", () => {
    expect(parseSocketInode("socket:[43470]")).toBe(43_470);
    for (const link of ["pipe:[43470]", "anon_inode:[eventpoll]", "/dev/null", "socket:[]", "socket:[12a]", " socket:[1]"]) expect(parseSocketInode(link)).toBeUndefined();
  });

  it("finds each holder of each inode with its start, skips a folder that it cannot read, and counts two links of one process one time", () => {
    const holders = socketHolders(new Set([43_470, 43_474, 43_490, 43_500, 99_999]), "/proc", fixtureFiles());
    expect(Object.fromEntries(holders)).toEqual({
      43470: [{ pid: 2001, startTicks: 101_000 }],
      43474: [{ pid: 2003, startTicks: 103_000 }],
      43490: [
        { pid: 2005, startTicks: 105_000 },
        { pid: 2006, startTicks: 105_100 },
      ],
    });
  });

  it("reads no folder for no inode", () => {
    const files = fixtureFiles();
    expect(socketHolders(new Set(), "/proc", files).size).toBe(0);
    expect(files.reads).toEqual([]);
  });

  it("gives the rows of a connection with their processes and starts, and the process 0 for a row with no holder", () => {
    expect(linuxTcpEndpoints(51_734, SITE4, "/proc", fixtureFiles())).toEqual([
      { localAddress: "127.0.0.1", localPort: 51_734, remoteAddress: "127.0.0.1", remotePort: SITE4, state: "established", pid: 2001, startedAt: 1_010_000 },
    ]);
    expect(linuxTcpEndpoints(52_100, SITE_DUAL, "/proc", fixtureFiles())).toEqual([
      { localAddress: "::ffff:7f00:1", localPort: 52_100, remoteAddress: "::ffff:7f00:1", remotePort: SITE_DUAL, state: "established", pid: 2007, startedAt: 1_070_000 },
    ]);
    // TIME_WAIT has no socket. The socket 43500 belongs to a process of another user.
    expect(linuxTcpEndpoints(51_900, SITE4, "/proc", fixtureFiles()).map((row) => row.pid)).toEqual([0]);
    expect(linuxTcpEndpoints(52_010, SITE4, "/proc", fixtureFiles()).map((row) => row.pid)).toEqual([0]);
    // A socket of two processes gives two rows.
    expect(linuxTcpEndpoints(52_000, SITE4, "/proc", fixtureFiles()).map((row) => row.pid)).toEqual([2005, 2006]);
  });

  it("reads only the IPv4 table when the computer has no tcp6, and no fd folder for a port with no row", () => {
    expect(linuxTcpEndpoints(34_552, SITE6, "/proc", fixtureFiles({ tcp6: false }))).toEqual([]);
    const files = fixtureFiles();
    expect(linuxTcpEndpoints(1, 2, "/proc", files)).toEqual([]);
    expect(files.reads).toEqual(["/proc/net/tcp", "/proc/net/tcp6"]);
  });
});

describe("resources.peer on the fixture of /proc (H272)", () => {
  it("walks from the peer up to claude, with the session and the role, as on Windows", () => {
    expect(fixtureResolver().resolve({ localPort: SITE4, remotePort: 51_734 })).toEqual({
      pid: 2001,
      exe: "node-MainThread",
      via: [2001, 1600, 1500],
      sessionId: SESSION.sessionId,
      session: "relay",
      role: "relay",
    });
  });

  it("finds a peer of IPv6 and of IPv4 mapped into IPv6. A peer with no claude above it is anonymous", () => {
    // The name of 2002 holds spaces and parentheses. The fields of its stat line start after the last ")".
    expect(fixtureResolver().resolve({ localPort: SITE6, remotePort: 34_552 })).toEqual({ pid: 2002, exe: "my (odd) name", via: [2002] });
    expect(fixtureResolver().resolve({ localPort: SITE_DUAL, remotePort: 52_100 })).toMatchObject({ pid: 2007, via: [2007, 1600, 1500], session: "relay" });
  });

  it("gives no session for a peer that is not on a loopback address, a row in TIME_WAIT, a socket of two processes or of another user", () => {
    const resolver = fixtureResolver();
    expect(codeOf(() => resolver.resolve({ localPort: SITE4, remotePort: 51_800 }))).toBe("NO_CONNECTION");
    expect(codeOf(() => resolver.resolve({ localPort: SITE4, remotePort: 51_900 }))).toBe("NO_CONNECTION");
    expect(codeOf(() => resolver.resolve({ localPort: SITE4, remotePort: 52_000 }))).toBe("NO_CONNECTION");
    expect(codeOf(() => resolver.resolve({ localPort: SITE4, remotePort: 52_010 }))).toBe("NO_CONNECTION");
  });
});

/** This function runs `change` before the read that comes after the read number `count` (1 or more) of `path`. */
function changeAfter(files: FakeProc, path: string, count: number, change: () => void): void {
  let seen = 0;
  let armed = false;
  files.beforeRead = (next) => {
    if (armed) {
      armed = false;
      change();
    }
    if (next === path && ++seen === count) armed = true;
  };
}

/** This function gives the session of an answer, or the code of a `PeerError`. */
function outcomeOf(run: () => Peer): string {
  try {
    return run().session ?? "anonymous";
  } catch (error) {
    return error instanceof PeerError ? error.code : String(error);
  }
}

describe("a process ID that goes to a new process during the lookup (H273)", () => {
  const holdersOf = (files: FakeProc): unknown => Object.fromEntries(socketHolders(new Set([43_470]), "/proc", files));

  it("gives a holder the start null when its process ID goes to a new process before the check of the holder", () => {
    // The new process starts after the first read of the link, and before the first read of the start.
    const files = fixtureFiles();
    changeAfter(files, "/proc/2001/fd/3", 1, () => reuse2001(files));
    expect(holdersOf(files)).toEqual({ 43470: [{ pid: 2001, startTicks: null }] });
  });

  it("gives a holder the start null when its process ID goes to a new process between the second read of the link and the second start", () => {
    const files = fixtureFiles();
    changeAfter(files, "/proc/2001/fd/3", 2, () => reuse2001(files));
    expect(holdersOf(files)).toEqual({ 43470: [{ pid: 2001, startTicks: null }] });
  });

  it("gives a holder the start null when it ends, or becomes a zombie, during the check", () => {
    const ended = fixtureFiles();
    changeAfter(ended, "/proc/2001/fd/3", 1, () => ended.processes.delete("2001"));
    expect(holdersOf(ended)).toEqual({ 43470: [{ pid: 2001, startTicks: null }] });
    const zombie = fixtureFiles();
    changeAfter(zombie, "/proc/2001/fd/3", 2, () => zombie.processes.set("2001", { stat: statLine(2001, "node-MainThread", 1600, 101_000, "Z"), fd: {} }));
    expect(holdersOf(zombie)).toEqual({ 43470: [{ pid: 2001, startTicks: null }] });
  });

  it("gives the start of a new process that holds the same socket during the check, because that process holds it", () => {
    const files = fixtureFiles();
    changeAfter(files, "/proc/2001/fd/3", 1, () => files.processes.set("2001", { stat: statLine(2001, "node-MainThread", 1600, 200_000), fd: { "3": "socket:[43470]" } }));
    expect(holdersOf(files)).toEqual({ 43470: [{ pid: 2001, startTicks: 200_000 }] });
  });

  it("gives PEER_GONE, not the session of the new process, when the process ID of the peer goes to a new process after the read of the socket", () => {
    for (const snapshot of [true, false]) {
      const files = fixtureFiles();
      const resolver = liveFixtureResolver(files, { snapshot, afterTcp: () => reuse2001(files) });
      expect(outcomeOf(() => resolver.resolve({ localPort: SITE4, remotePort: 51_734 })), `snapshot ${snapshot}`).toBe("PEER_GONE");
    }
  });

  it("gives PEER_GONE when the peer ends after the read of the socket, or during the read", () => {
    const after = fixtureFiles();
    expect(outcomeOf(() => liveFixtureResolver(after, { afterTcp: () => after.processes.delete("2001") }).resolve({ localPort: SITE4, remotePort: 51_734 }))).toBe("PEER_GONE");
    const during = fixtureFiles();
    changeAfter(during, "/proc/2001/fd/3", 1, () => reuse2001(during));
    expect(outcomeOf(() => liveFixtureResolver(during).resolve({ localPort: SITE4, remotePort: 51_734 }))).toBe("PEER_GONE");
  });

  it("gives the session of the peer with no change, from the snapshot and from a fresh read", () => {
    expect(liveFixtureResolver(fixtureFiles()).resolve({ localPort: SITE4, remotePort: 51_734 })).toEqual(ANSWER_2001);
    expect(liveFixtureResolver(fixtureFiles(), { snapshot: false }).resolve({ localPort: SITE4, remotePort: 51_734 })).toEqual(ANSWER_2001);
  });

  it("never names the session of a new process with the process ID of the peer, at each step of the lookup, for 300 seeds", () => {
    // The count of the reads of one lookup with a fresh read and no change.
    const probe = fixtureFiles();
    let reads = 0;
    probe.beforeRead = () => reads++;
    liveFixtureResolver(probe, { snapshot: false }).resolve({ localPort: SITE4, remotePort: 51_734 });
    const outcomes = new Map<string, number>();
    for (let seed = 1; seed <= 300; seed++) {
      const draw = random(`h273-reuse-${seed}`);
      const files = fixtureFiles();
      const at = draw.int(0, reads - 1);
      files.beforeRead = (_path, step) => {
        if (step === at) reuse2001(files);
      };
      const snapshot = draw.chance(0.5);
      const resolver = liveFixtureResolver(files, { snapshot });
      let peer: Peer | undefined;
      const outcome = outcomeOf(() => (peer = resolver.resolve({ localPort: SITE4, remotePort: 51_734 })));
      outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
      expect(["relay", "PEER_GONE", "NO_CONNECTION"], `seed ${seed} (generator seed ${draw.seed}): the change at the read ${at}, snapshot ${snapshot}`).toContain(outcome);
      if (outcome === "relay") expect(peer, `seed ${seed}`).toEqual(ANSWER_2001);
    }
    // Each outcome occurs, so the seeds examine the time before, during and after the read of the socket.
    expect(Object.fromEntries(outcomes)).toMatchObject({ relay: expect.any(Number), PEER_GONE: expect.any(Number), NO_CONNECTION: expect.any(Number) });
  });
});

describe("Claude Code with a version as its name on Linux (H274)", () => {
  /** The path of the program of the native installer of Claude Code. The link `~/.local/bin/claude` points to it. */
  const VERSIONED = "/home/user/.local/share/claude/versions/2.1.312";
  /** The fixture with the Claude Code process 1500 that has the name `name` and the program `exe`. */
  const claudeAs = (name: string, exe: string | undefined): FakeProc =>
    fixtureFiles({ change: { "1500": { stat: statLine(1500, name, 1, 100_000), fd: { "0": "/dev/pts/0" }, ...(exe === undefined ? {} : { exe }) } } });
  const resolve = (files: FakeProc): Peer => liveFixtureResolver(files, { snapshot: false }).resolve({ localPort: SITE4, remotePort: 51_734 });
  const ANONYMOUS: Peer = { pid: 2001, exe: "node-MainThread", via: [2001] };

  it("knows the paths of the program of Claude Code, and no other path", () => {
    for (const path of [VERSIONED, "/usr/bin/claude", "/opt/claude/versions/2.0.0-beta.1", "/srv/tools/claude/versions/1.2.3+build.5"]) expect(isClaudeProgram(path), path).toBe(true);
    for (const path of [
      "/usr/bin/node",
      `${VERSIONED}/node`,
      "/home/user/.local/share/claude/versions/latest",
      "/home/user/.local/share/claude/versions/2.1",
      "/home/user/.local/share/other/versions/2.1.312",
      "/opt/claude-code",
      "/usr/bin/xclaude",
      "/usr/bin/2.1.312",
      "claude",
      "2.1.312",
    ]) {
      expect(isClaudeProgram(path), path).toBe(false);
    }
  });

  it("finds Claude Code by the path of its program when its name is its version", () => {
    expect(resolve(claudeAs("2.1.312", VERSIONED))).toEqual(ANSWER_2001);
  });

  it("finds Claude Code after an update removed its program, from the path with ' (deleted)'", () => {
    const files = claudeAs("2.1.300", "/home/user/.local/share/claude/versions/2.1.300 (deleted)");
    expect(linuxProgramPath(1500, "/proc", files)).toBe("/home/user/.local/share/claude/versions/2.1.300");
    expect(resolve(files)).toEqual(ANSWER_2001);
  });

  it("does not take a name that looks like a version alone, with another program or with no read of the program", () => {
    expect(resolve(claudeAs("2.1.312", "/usr/bin/python3.12"))).toEqual(ANONYMOUS);
    expect(resolve(claudeAs("2.1.312", undefined))).toEqual(ANONYMOUS);
    expect(linuxProgramPath(1500, "/proc", claudeAs("2.1.312", undefined))).toBeUndefined();
  });

  it("keeps the name claude as before, also with no read of the program", () => {
    expect(resolve(claudeAs("claude", undefined))).toEqual(ANSWER_2001);
  });

  it("does not take the program of a new process with the process ID of a parent in the snapshot (H273)", () => {
    // The snapshot has the old 1600 (bash). The new process 1600 runs the program of Claude Code. The walk goes on to 1500.
    const files = fixtureFiles({ change: { "1600": { stat: statLine(1600, "2.1.312", 1, 300_000), fd: {}, exe: VERSIONED } } });
    expect(liveFixtureResolver(files).resolve({ localPort: SITE4, remotePort: 51_734 })).toEqual(ANSWER_2001);
  });

  it("finds Claude Code only by a path of Claude Code, for 200 seeds of versions and paths", () => {
    const prefixes = ["/home/user/.local/share", "/opt", "/usr/lib", "/srv/tools"];
    for (let seed = 1; seed <= 200; seed++) {
      const draw = random(`h274-paths-${seed}`);
      const version = `${draw.int(0, 9)}.${draw.int(0, 9)}.${draw.int(0, 999)}${draw.chance(0.2) ? `-beta.${draw.int(0, 9)}` : ""}`;
      const prefix = draw.pick(prefixes);
      const other = draw.pick([
        `${prefix}/other/versions/${version}`,
        `/usr/bin/${version}`,
        `${prefix}/claude/versions/${version}/bin`,
        `${prefix}/claude-code/versions/${version}`,
        `${prefix}/claude/version/${version}`,
      ]);
      const label = `seed ${seed} (generator seed ${draw.seed}): ${version}`;
      expect(resolve(claudeAs(version, `${prefix}/claude/versions/${version}`)), label).toEqual(ANSWER_2001);
      expect(resolve(claudeAs(version, other)), `${label}, ${other}`).toEqual(ANONYMOUS);
    }
  });
});

/** This function starts a server on an address and a free port. */
async function listen(host: string): Promise<Server> {
  const server = createServer((socket) => socket.on("error", () => {}));
  server.listen(0, host);
  await once(server, "listening");
  return server;
}

const portOf = (server: Server): number => (server.address() as AddressInfo).port;

describe.skipIf(process.platform !== "linux")("resources.peer on this Linux computer (H272)", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  });

  /** This function makes a resolver on the real `/proc` and the session files of a folder. */
  function liveResolver(sessions: string): PeerResolver {
    const sampler = linuxSampler();
    return new PeerResolver({
      tcpEndpoints: (localPort, remotePort) => sampler.tcpEndpoints?.(localPort, remotePort) ?? [],
      processes: () => sampler.processes(),
      freshProcesses: () => sampler.processes(),
      processStart: (pid) => sampler.processStart?.(pid),
      programPath: (pid) => sampler.programPath?.(pid),
      sessions: () => readSessions(sessions),
      freshSessions: () => readSessions(sessions),
      roles: () => [],
    });
  }

  /**
   * This function starts `/bin/sh` from the path that `program` gives in a new folder, as the parent of a node client of a
   * loopback server. It gives the server, the shell, the process and the port of the client, and the folder of the sessions.
   */
  async function clientUnder(program: (dir: string) => string) {
    const dir = mkdtempSync(join(tmpdir(), "headroom-peer-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sessions = join(dir, "sessions");
    mkdirSync(sessions);
    const path = program(dir);
    const server = await listen("127.0.0.1");
    cleanups.push(() => server.close());
    const script = join(dir, "client.cjs");
    writeFileSync(
      script,
      `const socket = require("node:net").connect(${portOf(server)}, "127.0.0.1", () => process.stdout.write(process.pid + " " + socket.localPort + "\\n"));\n` +
        `process.stdin.on("end", () => process.exit(0));\nprocess.stdin.resume();\n`,
    );
    // The command "; true" keeps the shell alive as the parent of node.
    const shell = spawn(path, ["-c", `"${process.execPath}" "${script}"; true`], { stdio: ["pipe", "pipe", "inherit"] });
    cleanups.push(() => shell.kill());
    const [line] = (await once(shell.stdout, "data")) as [Buffer];
    const [peerPid, clientPort] = line.toString().trim().split(" ").map(Number);
    if (shell.pid === undefined || peerPid === undefined || clientPort === undefined) throw new Error("The child gave no process ID and no port");
    return { server, shell, shellPid: shell.pid, peerPid, clientPort, sessions };
  }

  it("finds a child process that holds a loopback connection, and the claude process above it", async () => {
    // A shell with the name claude: Linux gives the name of the link to the program, so the walk sees `claude`.
    const { server, shell, shellPid, peerPid, clientPort, sessions } = await clientUnder((dir) => {
      symlinkSync("/bin/sh", join(dir, "claude"));
      return join(dir, "claude");
    });
    writeFileSync(join(sessions, `${shellPid}.json`), JSON.stringify({ pid: shellPid, sessionId: "6a1f0c9e-2222-4c42-a6bd-7d856e31cc16", name: "h272-test" }));

    const peer = liveResolver(sessions).resolve({ localPort: portOf(server), remotePort: clientPort });
    expect(peer).toEqual({ pid: peerPid, exe: expect.any(String), via: [peerPid, shellPid], sessionId: "6a1f0c9e-2222-4c42-a6bd-7d856e31cc16", session: "h272-test" });
    expect(peer.exe).toMatch(/^node/);

    shell.stdin.end();
    await once(shell, "exit");
  }, 20_000);

  it("finds a claude process that runs from the folder of versions of the native installer, with its version as its name (H274)", async () => {
    // The native installer runs the program `~/.local/share/claude/versions/<version>`. A start from that path gives the name `2.1.312`.
    const { server, shell, shellPid, peerPid, clientPort, sessions } = await clientUnder((dir) => {
      const versions = join(dir, "share", "claude", "versions");
      mkdirSync(versions, { recursive: true });
      const program = join(versions, "2.1.312");
      copyFileSync("/bin/sh", program);
      chmodSync(program, 0o755);
      return program;
    });
    writeFileSync(join(sessions, `${shellPid}.json`), JSON.stringify({ pid: shellPid, sessionId: "7c2e1d0f-4444-4c42-a6bd-7d856e31cc16", name: "h274-test" }));
    expect(linuxSampler().processes().find((info) => info.pid === shellPid)?.name).toBe("2.1.312");

    const peer = liveResolver(sessions).resolve({ localPort: portOf(server), remotePort: clientPort });
    expect(peer).toEqual({ pid: peerPid, exe: expect.any(String), via: [peerPid, shellPid], sessionId: "7c2e1d0f-4444-4c42-a6bd-7d856e31cc16", session: "h274-test" });

    shell.stdin.end();
    await once(shell, "exit");
  }, 20_000);

  it("finds this process for its own loopback connection of IPv6, and no peer for a connection that is not on loopback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-peer-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const resolver = liveResolver(dir);
    const open = async (host: string): Promise<{ readonly server: Server; readonly client: Socket }> => {
      const server = await listen(host);
      const client = connect(portOf(server), host);
      await once(client, "connect");
      cleanups.push(() => server.close(), () => client.destroy());
      return { server, client };
    };

    const local = await open("::1").catch(() => undefined);
    if (local !== undefined) {
      expect(resolver.resolve({ localPort: portOf(local.server), remotePort: local.client.localPort ?? 0 })).toMatchObject({ pid: process.pid });
    }

    // An address of an adapter of this computer, which is not a loopback address.
    const address = Object.values(networkInterfaces())
      .flat()
      .find((info) => info !== undefined && info.family === "IPv4" && !info.internal)?.address;
    if (address === undefined) return;
    const remote = await open(address);
    expect(codeOf(() => resolver.resolve({ localPort: portOf(remote.server), remotePort: remote.client.localPort ?? 0 }))).toBe("NO_CONNECTION");
  }, 20_000);
});
