import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, connect, type AddressInfo, type Server, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { linuxSampler, linuxTcpEndpoints, parseSocketInode, parseStat, socketHolders, type ProcFiles } from "./linux.ts";
import { parseProcTcpEndpoints } from "./network.ts";
import { readSessions } from "./owners.ts";
import { PeerError, PeerResolver } from "./peer.ts";
import type { ProcessLink, SessionInfo } from "./types.ts";

/** The fixture of `/proc` (H272): the real text of `/proc/net/tcp` and `tcp6` of a Debian computer, with added rows. */
const FIXTURE = join(import.meta.dirname, "fixtures", "proc-net");
const TCP = readFileSync(join(FIXTURE, "tcp"), "utf8");
const TCP6 = readFileSync(join(FIXTURE, "tcp6"), "utf8");
const PROCESSES = (JSON.parse(readFileSync(join(FIXTURE, "processes.json"), "utf8")) as { processes: Record<string, { stat: string; fd: Record<string, string> | null }> }).processes;

/** The ports of the fixture. The site listens on 33119 (IPv4), 44483 (`::1`) and 39963 (`::`, with IPv4 mapped into IPv6). */
const SITE4 = 33_119;
const SITE6 = 44_483;
const SITE_DUAL = 39_963;

/** An error with a code, as `readdirSync` and `readlinkSync` give it. */
function fsError(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

/** This function makes a fake `/proc` from the fixture. A folder `fd` of null refuses the read, as for a process of another user. */
function fixtureFiles(options: { readonly tcp6?: boolean } = {}): ProcFiles & { readonly reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    readFile: (path) => {
      reads.push(path);
      if (path === "/proc/net/tcp") return TCP;
      if (path === "/proc/net/tcp6" && options.tcp6 !== false) return TCP6;
      throw fsError("ENOENT", path);
    },
    readdir: (path) => {
      reads.push(path);
      if (path === "/proc") return ["net", "self", "stat", ...Object.keys(PROCESSES)];
      const match = /^\/proc\/(\d+)\/fd$/.exec(path);
      const entry = match?.[1] === undefined ? undefined : PROCESSES[match[1]];
      if (entry === undefined) throw fsError("ENOENT", path);
      if (entry.fd === null) throw fsError("EACCES", path);
      return Object.keys(entry.fd);
    },
    readlink: (path) => {
      const match = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(path);
      const link = match?.[1] === undefined || match[2] === undefined ? undefined : PROCESSES[match[1]]?.fd?.[match[2]];
      if (link === undefined) throw fsError("ENOENT", path);
      return link;
    },
  };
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
    sessions: () => [SESSION],
    freshSessions: () => [SESSION],
    roles: () => [{ id: "relay", status: "active", sessionId: SESSION.sessionId, sessionName: "relay" }],
  });
}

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

  it("finds each holder of each inode, skips a folder that it cannot read, and counts two links of one process one time", () => {
    const holders = socketHolders(new Set([43_470, 43_474, 43_490, 43_500, 99_999]), "/proc", fixtureFiles());
    expect(Object.fromEntries(holders)).toEqual({ 43470: [2001], 43474: [2003], 43490: [2005, 2006] });
  });

  it("reads no folder for no inode", () => {
    const files = fixtureFiles();
    expect(socketHolders(new Set(), "/proc", files).size).toBe(0);
    expect(files.reads).toEqual([]);
  });

  it("gives the rows of a connection with their processes, and the process 0 for a row with no holder", () => {
    expect(linuxTcpEndpoints(51_734, SITE4, "/proc", fixtureFiles())).toEqual([
      { localAddress: "127.0.0.1", localPort: 51_734, remoteAddress: "127.0.0.1", remotePort: SITE4, state: "established", pid: 2001 },
    ]);
    expect(linuxTcpEndpoints(52_100, SITE_DUAL, "/proc", fixtureFiles())).toEqual([
      { localAddress: "::ffff:7f00:1", localPort: 52_100, remoteAddress: "::ffff:7f00:1", remotePort: SITE_DUAL, state: "established", pid: 2007 },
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
      sessions: () => readSessions(sessions),
      freshSessions: () => readSessions(sessions),
      roles: () => [],
    });
  }

  it("finds a child process that holds a loopback connection, and the claude process above it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-peer-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sessions = join(dir, "sessions");
    mkdirSync(sessions);
    // A shell with the name claude: Linux gives the name of the link to the program, so the walk sees `claude`.
    symlinkSync("/bin/sh", join(dir, "claude"));
    const server = await listen("127.0.0.1");
    cleanups.push(() => server.close());
    const script = join(dir, "client.cjs");
    writeFileSync(
      script,
      `const socket = require("node:net").connect(${portOf(server)}, "127.0.0.1", () => process.stdout.write(process.pid + " " + socket.localPort + "\\n"));\n` +
        `process.stdin.on("end", () => process.exit(0));\nprocess.stdin.resume();\n`,
    );
    // The command "; true" keeps the shell alive as the parent of node.
    const shell = spawn(join(dir, "claude"), ["-c", `"${process.execPath}" "${script}"; true`], { stdio: ["pipe", "pipe", "inherit"] });
    cleanups.push(() => shell.kill());
    const [line] = (await once(shell.stdout, "data")) as [Buffer];
    const [peerPid, clientPort] = line.toString().trim().split(" ").map(Number);
    if (shell.pid === undefined || peerPid === undefined || clientPort === undefined) throw new Error("The child gave no process ID and no port");
    writeFileSync(join(sessions, `${shell.pid}.json`), JSON.stringify({ pid: shell.pid, sessionId: "6a1f0c9e-2222-4c42-a6bd-7d856e31cc16", name: "h272-test" }));

    const peer = liveResolver(sessions).resolve({ localPort: portOf(server), remotePort: clientPort });
    expect(peer).toEqual({ pid: peerPid, exe: expect.any(String), via: [peerPid, shell.pid], sessionId: "6a1f0c9e-2222-4c42-a6bd-7d856e31cc16", session: "h272-test" });
    expect(peer.exe).toMatch(/^node/);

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
