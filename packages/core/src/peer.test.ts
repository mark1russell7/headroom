import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isLoopback, mergeRoles, parseRoleFile, parseRoles, PeerError, PeerResolver, RoleBook, roleOf, type Role, type PeerSources } from "./peer.ts";
import type { ProcessLink, SessionInfo, TcpEndpoints, WindowsService } from "./types.ts";

const SITE = 4731;
const CLIENT = 50_123;

const proc = (pid: number, ppid: number, name: string, startedAt: number | undefined): ProcessLink => ({ pid, ppid, name, startedAt });

/** The client row of a loopback connection from the port CLIENT to the port SITE, and the row of the site. */
const rows = (pid: number, address: string = "127.0.0.1", client: number = CLIENT): TcpEndpoints[] => [
  { localAddress: address, localPort: client, remoteAddress: address, remotePort: SITE, state: "established", pid },
  { localAddress: address, localPort: SITE, remoteAddress: address, remotePort: client, state: "established", pid: 999 },
];

const ROLES: Role[] = [
  { id: "headroom", status: "active", sessionId: "19f84d12-aaaa", sessionName: "headroom" },
  { id: "reviewer", status: "active", sessionId: "13a01f2a-bbbb", sessionName: "reviews" },
  { id: "lab", status: "parked", sessionId: null, sessionName: null },
  { id: "assistant-client", status: "retired", sessionId: "9e129985-cccc", sessionName: "assistant-client" },
];

interface Fake {
  readonly sources: PeerSources;
  readonly calls: { fresh: number; freshSessions: number };
  setSnapshot(list: readonly ProcessLink[]): void;
}

/** This function makes the sources of a resolver: claude.exe (10) > bash.exe (11) > node.exe (12), and an orphan node.exe (20). */
function fake(options: {
  readonly tcp?: readonly TcpEndpoints[] | null;
  readonly snapshot?: readonly ProcessLink[];
  readonly fresh?: readonly ProcessLink[];
  readonly starts?: ReadonlyMap<number, number> | null;
  readonly sessions?: readonly SessionInfo[];
  readonly freshSessions?: readonly SessionInfo[];
}): Fake {
  const tree = [proc(1, 0, "explorer.exe", 100), proc(10, 1, "claude.exe", 200), proc(11, 10, "bash.exe", 300), proc(12, 11, "node.exe", 400), proc(20, 1, "node.exe", 500)];
  let snapshot = options.snapshot ?? tree;
  const fresh = options.fresh ?? snapshot;
  const sessions = options.sessions ?? [{ pid: 10, name: "headroom", sessionId: "19f84d12-aaaa", status: "busy", cwd: null, startedAt: 200 }];
  const calls = { fresh: 0, freshSessions: 0 };
  const tcp = options.tcp === undefined ? rows(12) : options.tcp;
  const starts = options.starts === undefined ? new Map([...fresh].map((info) => [info.pid, info.startedAt ?? 0])) : options.starts;
  const sources: PeerSources = {
    tcpEndpoints: tcp === null ? undefined : (local, remote) => tcp.filter((row) => row.localPort === local && row.remotePort === remote),
    processes: () => snapshot,
    freshProcesses: () => {
      calls.fresh += 1;
      return fresh;
    },
    processStart: starts === null ? undefined : (pid) => starts.get(pid),
    sessions: () => sessions,
    freshSessions: () => {
      calls.freshSessions += 1;
      return options.freshSessions ?? sessions;
    },
    roles: () => ROLES,
  };
  return { sources, calls, setSnapshot: (list) => (snapshot = list) };
}

const input = { localPort: SITE, remotePort: CLIENT };

/** This function gives the code of the error of a call. */
function codeOf(call: () => unknown): string | undefined {
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(PeerError);
    return (error as PeerError).code;
  }
  return undefined;
}

describe("PeerResolver", () => {
  it("gives the session and the role of a direct claude.exe peer", () => {
    const { sources } = fake({ tcp: rows(10) });
    expect(new PeerResolver(sources).resolve(input)).toEqual({ pid: 10, exe: "claude.exe", via: [10], sessionId: "19f84d12-aaaa", session: "headroom", role: "headroom" });
  });

  it("walks from a node child two levels down to its claude.exe", () => {
    const { sources } = fake({});
    expect(new PeerResolver(sources).resolve(input)).toEqual({ pid: 12, exe: "node.exe", via: [12, 11, 10], sessionId: "19f84d12-aaaa", session: "headroom", role: "headroom" });
  });

  it("finds the connection on the IPv6 loopback and on a mapped IPv4 address", () => {
    expect(new PeerResolver(fake({ tcp: rows(12, "::1") }).sources).resolve(input).pid).toBe(12);
    expect(new PeerResolver(fake({ tcp: rows(12, "::ffff:7f00:1") }).sources).resolve(input).pid).toBe(12);
  });

  it("tells that the roles are unknown, and gives no role, when no roles file is set (H57)", () => {
    const { sources } = fake({});
    const unknown: PeerSources = { ...sources, roles: () => [], rolesState: () => "roles unknown" };
    const peer = new PeerResolver(unknown).resolve(input);
    expect(peer).toMatchObject({ pid: 12, session: "headroom", rolesUnknown: true });
    expect(peer).not.toHaveProperty("role");
    const known: PeerSources = { ...sources, rolesState: () => "roles known" };
    expect(new PeerResolver(known).resolve(input)).not.toHaveProperty("rolesUnknown");
  });

  it("gives an anonymous peer with no claude.exe above it, and no error", () => {
    const { sources } = fake({ tcp: rows(20) });
    expect(new PeerResolver(sources).resolve(input)).toEqual({ pid: 20, exe: "node.exe", via: [20] });
  });

  it("stops the walk at a parent that started after its child: a process ID in use again", () => {
    // The real parent 11 ended. A new bash.exe got its ID after node.exe started.
    const snapshot = [proc(10, 1, "claude.exe", 200), proc(11, 10, "bash.exe", 900), proc(12, 11, "node.exe", 400)];
    const { sources } = fake({ snapshot });
    expect(new PeerResolver(sources).resolve(input)).toEqual({ pid: 12, exe: "node.exe", via: [12] });
  });

  it("stops the walk at a parent with no start, because it fails closed", () => {
    const snapshot = [proc(10, 1, "claude.exe", 200), proc(11, 10, "bash.exe", undefined), proc(12, 11, "node.exe", 400)];
    const { sources } = fake({ snapshot, starts: new Map([[12, 400]]) });
    expect(new PeerResolver(sources).resolve(input).via).toEqual([12]);
  });

  it("walks at most 16 parents", () => {
    const deep = [proc(10, 1, "claude.exe", 200)];
    for (let pid = 30; pid <= 46; pid++) deep.push(proc(pid, pid === 30 ? 10 : pid - 1, "node.exe", 300 + pid));
    // The peer 46 has 16 node.exe parents (45 to 30) before claude.exe.
    expect(new PeerResolver(fake({ tcp: rows(46), snapshot: deep }).sources).resolve(input).session).toBeUndefined();
    expect(new PeerResolver(fake({ tcp: rows(45), snapshot: deep }).sources).resolve(input)).toMatchObject({
      via: [45, 44, 43, 42, 41, 40, 39, 38, 37, 36, 35, 34, 33, 32, 31, 30, 10],
      session: "headroom",
    });
  });

  it("gives NO_CONNECTION without a client row with a process on the loopback", () => {
    expect(codeOf(() => new PeerResolver(fake({ tcp: [] }).sources).resolve(input))).toBe("NO_CONNECTION");
    expect(codeOf(() => new PeerResolver(fake({ tcp: rows(12) }).sources).resolve({ localPort: SITE, remotePort: CLIENT + 5 }))).toBe("NO_CONNECTION");
    expect(codeOf(() => new PeerResolver(fake({ tcp: rows(12, "192.168.1.5") }).sources).resolve(input))).toBe("NO_CONNECTION");
    expect(codeOf(() => new PeerResolver(fake({ tcp: [{ ...rows(12)[0]!, state: "time-wait", pid: 0 }] }).sources).resolve(input))).toBe("NO_CONNECTION");
  });

  it("gives NO_CONNECTION when two processes hold rows of the same ports", () => {
    const tcp = [...rows(12), ...rows(20, "::1")];
    expect(codeOf(() => new PeerResolver(fake({ tcp }).sources).resolve(input))).toBe("NO_CONNECTION");
  });

  it("gives PEER_GONE when the peer ended before the walk", () => {
    const starts = new Map([[10, 200]]);
    const { sources, calls } = fake({ starts, fresh: [proc(10, 1, "claude.exe", 200)] });
    expect(codeOf(() => new PeerResolver(sources).resolve(input))).toBe("PEER_GONE");
    expect(calls.fresh).toBe(1);
  });

  it("gives PEER_GONE, not the session of the new process, when a process that started after the bind has the process ID (Windows)", () => {
    // The holder 12 bound its socket at 450 and ended. A new node.exe of the session got the process ID 12 at 90,000.
    const tree = [proc(10, 1, "claude.exe", 200), proc(11, 10, "bash.exe", 300), proc(12, 11, "node.exe", 90_000)];
    const bound = (at: number, pid = 12): TcpEndpoints[] => rows(pid).slice(0, 1).map((row) => ({ ...row, boundAt: at }));
    const outcome = (tcp: readonly TcpEndpoints[]) => () => new PeerResolver(fake({ tcp, snapshot: tree }).sources).resolve(input);
    expect(outcome(bound(450))).toThrow(expect.objectContaining({ code: "PEER_GONE", reason: "new-process" }));
    // The holder that made the socket started before its bind. The two clocks can differ by one tick of 15.6 ms.
    expect(outcome(bound(90_500))().session).toBe("headroom");
    expect(outcome(bound(89_985))().session).toBe("headroom");
    // Two rows of one process: the first bind decides.
    expect(outcome([...bound(90_500), ...bound(450)])).toThrow(expect.objectContaining({ reason: "new-process" }));
    // A walk in the cache does not hide the new process.
    const at = { value: 90_500 };
    const { sources } = fake({ snapshot: tree });
    const resolver = new PeerResolver({ ...sources, tcpEndpoints: () => bound(at.value) });
    expect(resolver.resolve(input).session).toBe("headroom");
    at.value = 450;
    expect(codeOf(() => resolver.resolve(input))).toBe("PEER_GONE");
  });

  it("gives PEER_GONE without a live start read when no read has the peer", () => {
    const { sources } = fake({ snapshot: [], fresh: [], starts: null });
    expect(codeOf(() => new PeerResolver(sources).resolve(input))).toBe("PEER_GONE");
  });

  it("gives NOT_SUPPORTED on a platform with no process for a TCP row", () => {
    expect(codeOf(() => new PeerResolver(fake({ tcp: null }).sources).resolve(input))).toBe("NOT_SUPPORTED");
  });

  it("reads the processes again for a peer that is younger than the snapshot", () => {
    const young = [proc(10, 1, "claude.exe", 200), proc(13, 10, "node.exe", 700)];
    const { sources, calls } = fake({ tcp: rows(13), snapshot: [proc(10, 1, "claude.exe", 200)], fresh: young });
    expect(new PeerResolver(sources).resolve(input)).toMatchObject({ pid: 13, via: [13, 10], session: "headroom" });
    expect(calls.fresh).toBe(1);
  });

  it("reads the processes again when the snapshot has an older process with the ID of the peer", () => {
    const snapshot = [proc(10, 1, "claude.exe", 200), proc(12, 1, "node.exe", 50)];
    const fresh = [proc(10, 1, "claude.exe", 200), proc(11, 10, "bash.exe", 300), proc(12, 11, "node.exe", 400)];
    const { sources, calls } = fake({ snapshot, fresh });
    expect(new PeerResolver(sources).resolve(input).via).toEqual([12, 11, 10]);
    expect(calls.fresh).toBe(1);
  });

  it("keeps the walk in the cache, and removes it when a new snapshot does not have the peer", () => {
    const young = [proc(10, 1, "claude.exe", 200), proc(13, 10, "node.exe", 700)];
    // The node.exe 13 connects from the port CLIENT, and the claude.exe 10 from the port CLIENT + 1.
    const tcp = [...rows(13), ...rows(10, "127.0.0.1", CLIENT + 1)];
    const { sources, calls, setSnapshot } = fake({ tcp, snapshot: [proc(10, 1, "claude.exe", 200)], fresh: young });
    const resolver = new PeerResolver(sources);
    resolver.resolve(input);
    resolver.resolve(input);
    expect(calls.fresh).toBe(1);
    expect(resolver.cached).toBe(1);
    // The next snapshot has the peer, so the walk stays.
    setSnapshot([...young]);
    resolver.resolve(input);
    expect(resolver.cached).toBe(1);
    expect(calls.fresh).toBe(1);
    // A snapshot without the peer removes its walk. Thus the next call for the peer walks again with a fresh read.
    setSnapshot([proc(10, 1, "claude.exe", 200)]);
    expect(resolver.resolve({ localPort: SITE, remotePort: CLIENT + 1 }).session).toBe("headroom");
    expect(resolver.cached).toBe(1);
    resolver.resolve(input);
    expect(calls.fresh).toBe(2);
    expect(resolver.cached).toBe(2);
  });

  it("keeps no walk without a live start", () => {
    const resolver = new PeerResolver(fake({ starts: null }).sources);
    expect(resolver.resolve(input).session).toBe("headroom");
    expect(resolver.cached).toBe(0);
  });

  it("gives no session when the claude.exe of a cached walk ended", () => {
    const starts = new Map([[10, 200], [11, 300], [12, 400]]);
    const { sources } = fake({ starts });
    const resolver = new PeerResolver(sources);
    expect(resolver.resolve(input).session).toBe("headroom");
    starts.delete(10);
    expect(resolver.resolve(input)).toEqual({ pid: 12, exe: "node.exe", via: [12] });
  });

  it("reads the session files again for a session that is younger than the last read, one time until the next read", () => {
    const fresh = [{ pid: 10, name: "reviews", sessionId: "13a01f2a-bbbb", status: null, cwd: null }];
    const { sources, calls } = fake({ sessions: [], freshSessions: fresh });
    const resolver = new PeerResolver(sources);
    expect(resolver.resolve(input)).toMatchObject({ session: "reviews", sessionId: "13a01f2a-bbbb", role: "reviewer" });
    resolver.resolve(input);
    expect(calls.freshSessions).toBe(1);
  });

  it("gives a claude.exe with no session file no session, and reads the files one time", () => {
    const { sources, calls } = fake({ sessions: [], freshSessions: [] });
    const resolver = new PeerResolver(sources);
    expect(resolver.resolve(input)).toEqual({ pid: 12, exe: "node.exe", via: [12, 11, 10], noSessionFile: true });
    resolver.resolve(input);
    expect(calls.freshSessions).toBe(1);
  });

  it("does not take the session file of an older claude.exe with the same process ID", () => {
    const sessions = [{ pid: 10, name: "headroom", sessionId: "19f84d12-aaaa", status: null, cwd: null, startedAt: 150 }];
    expect(new PeerResolver(fake({ sessions }).sources).resolve(input).session).toBeUndefined();
  });
});

describe("PeerResolver services (H266)", () => {
  const TAILSCALE: WindowsService = { name: "Tailscale", pid: 30, program: "C:\Program Files\Tailscale\tailscaled.exe", account: "LocalSystem" };
  // The service 30 and its child 31 run as LocalSystem, so a user reads no live start of them. A user process 40 has the same name.
  const tree = [
    proc(1, 0, "services.exe", 50),
    proc(30, 1, "tailscaled.exe", 150),
    proc(31, 30, "tailscaled.exe", 160),
    proc(40, 1, "tailscaled.exe", 600),
    proc(41, 30, "node.exe", 100),
  ];
  const starts = new Map([[40, 600], [41, 100]]);
  const withServices = (tcp: TcpEndpoints[], read: (pid: number) => readonly WindowsService[]): PeerSources => ({
    ...fake({ tcp, snapshot: tree, starts }).sources,
    servicesOfProcess: read,
  });
  const byPid = (pid: number): readonly WindowsService[] => (pid === 30 ? [TAILSCALE] : []);

  it("gives the service of the parent of a peer, and of a peer that is the service", () => {
    expect(new PeerResolver(withServices(rows(31), byPid)).resolve(input)).toEqual({ pid: 31, exe: "tailscaled.exe", via: [31], services: [{ ...TAILSCALE, process: "parent" }] });
    expect(new PeerResolver(withServices(rows(30), byPid)).resolve(input).services).toEqual([{ ...TAILSCALE, process: "peer" }]);
  });

  it("gives no service to a user process with the name of the service", () => {
    expect(new PeerResolver(withServices(rows(40), byPid)).resolve(input)).toEqual({ pid: 40, exe: "tailscaled.exe", via: [40] });
  });

  it("gives no service of a parent that started after the peer: a process ID in use again", () => {
    expect(new PeerResolver(withServices(rows(41), byPid)).resolve(input).services).toBeUndefined();
  });

  it("gives no service and no error when the read fails, and reads again at the next call", () => {
    let calls = 0;
    const read = (pid: number): readonly WindowsService[] => {
      calls += 1;
      if (calls === 1) throw new Error("OpenSCManagerW failed");
      return byPid(pid);
    };
    const resolver = new PeerResolver(withServices(rows(31), read));
    expect(resolver.resolve(input).services).toBeUndefined();
    expect(resolver.resolve(input).services).toEqual([{ ...TAILSCALE, process: "parent" }]);
  });

  it("keeps the services of a peer with a start, and reads them again for a new process with its ID", () => {
    const reads: number[] = [];
    const read = (pid: number): readonly WindowsService[] => {
      reads.push(pid);
      return byPid(pid);
    };
    // The peer has no live start, so each call walks the fresh read. The services stay by the start of the read.
    let current: readonly ProcessLink[] = tree;
    const { sources } = fake({ tcp: rows(31), snapshot: tree, starts });
    const resolver = new PeerResolver({ ...sources, processes: () => current, freshProcesses: () => current, servicesOfProcess: read });
    resolver.resolve(input);
    resolver.resolve(input);
    expect(reads).toEqual([31, 30]);
    current = [...tree.filter((info) => info.pid !== 31), proc(31, 1, "tailscaled.exe", 700)];
    expect(resolver.resolve(input).services).toBeUndefined();
    expect(reads).toEqual([31, 30, 31, 1]);
  });

  it("gives no services without a read of the services", () => {
    expect(new PeerResolver(fake({ tcp: rows(31), snapshot: tree, starts }).sources).resolve(input).services).toBeUndefined();
  });
});

describe("roleOf", () => {
  it("matches the session ID first, then the session name, then the role ID", () => {
    expect(roleOf({ sessionId: "19f84d12-aaaa", name: "renamed" }, ROLES)).toBe("headroom");
    expect(roleOf({ sessionId: "other", name: "reviews" }, ROLES)).toBe("reviewer");
    expect(roleOf({ sessionId: "", name: "lab" }, ROLES)).toBe("lab");
    expect(roleOf({ sessionId: "other", name: "nobody" }, ROLES)).toBeUndefined();
  });

  it("does not match a retired role", () => {
    expect(roleOf({ sessionId: "9e129985-cccc", name: "assistant-client" }, ROLES)).toBeUndefined();
  });
});

describe("parseRoles and RoleBook", () => {
  const json = JSON.stringify({
    roles: [
      { id: "organizer", status: "active", session: { name: "organizer", id: "e283aec6" } },
      { id: "lab", status: "parked", session: { name: null, id: "763a6c34" } },
      { title: "no id" },
    ],
  });

  it("reads the roles with their sessions", () => {
    expect(parseRoles(json)).toEqual([
      { id: "organizer", status: "active", sessionId: "e283aec6", sessionName: "organizer" },
      { id: "lab", status: "parked", sessionId: "763a6c34", sessionName: null },
    ]);
    expect(parseRoles("{}")).toEqual([]);
  });

  it("reads the file again after a change, and gives no roles for a missing or bad file", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-roles-"));
    try {
      const file = join(dir, "roles.json");
      const book = new RoleBook(file);
      expect(book.roles()).toEqual([]);
      writeFileSync(file, json);
      expect(book.roles().map((role) => role.id)).toEqual(["organizer", "lab"]);
      writeFileSync(file, "{ not json, and longer than before");
      expect(book.roles()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a roles.json that is a list", () => {
    expect(parseRoles(JSON.stringify([{ id: "maker" }, [1], null])).map((role) => role.id)).toEqual(["maker"]);
  });
});

describe("RoleBook with no roles file (H57)", () => {
  it("has no roles, and reports the state roles unknown", () => {
    const book = new RoleBook(null);
    expect(book.roles()).toEqual([]);
    expect(book.state).toBe("roles unknown");
  });

  it("changes the state with the setting, and forgets the roles of the file at a clear", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-roles-state-"));
    try {
      const file = join(dir, "roles.json");
      writeFileSync(file, JSON.stringify({ roles: [{ id: "shop" }] }));
      const book = new RoleBook(null);
      book.useFile(file);
      expect(book.state).toBe("roles known");
      expect(book.roles().map((role) => role.id)).toEqual(["shop"]);
      book.useFile(null);
      expect(book.state).toBe("roles unknown");
      expect(book.roles()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stays known with a file that does not exist: the setting is there, so the roles are an empty list", () => {
    expect(new RoleBook("/nowhere/roles.json").state).toBe("roles known");
  });
});

describe("RoleBook.useFile (H57)", () => {
  it("reads the new registry and the role files next to it", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-roles-"));
    try {
      const first = join(dir, "a", "roles.json");
      const second = join(dir, "b", "roles.json");
      mkdirSync(join(dir, "a"));
      mkdirSync(join(dir, "b", "roles"), { recursive: true });
      writeFileSync(first, JSON.stringify({ roles: [{ id: "first" }] }));
      writeFileSync(second, JSON.stringify({ roles: [{ id: "second" }] }));
      writeFileSync(join(dir, "b", "roles", "third.json"), JSON.stringify({ id: "third" }));
      const book = new RoleBook(first);
      expect(book.roles().map((role) => role.id)).toEqual(["first"]);
      book.useFile(second);
      expect(book.roles().map((role) => role.id).sort()).toEqual(["second", "third"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("RoleBook with the role files", () => {
  const registry = {
    roles: [
      { id: "organizer", status: "active", session: { name: "organizer", id: "e283aec6" } },
      { id: "lab", status: "parked", session: { name: null, id: "763a6c34" } },
      { id: "vex", status: "active", session: { name: "vex", id: "aa11" } },
    ],
  };

  /** This function makes a temporary registry: `roles.json` and the files of the folder `roles`. A string is the raw text of a file. */
  function withRegistry(files: Record<string, unknown>, run: (book: RoleBook, dir: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "headroom-role-files-"));
    try {
      for (const [path, value] of Object.entries(files)) {
        const file = join(dir, path);
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
      }
      run(new RoleBook(join(dir, "roles.json")), dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("lets a role file win over the entry of its role in roles.json, at the same place", () => {
    const file = { id: "organizer", status: "active", session: { name: "organizer", id: "f00d" } };
    withRegistry({ "roles.json": registry, "roles/organizer.json": file }, (book) => {
      expect(book.roles().map((role) => [role.id, role.sessionId])).toEqual([["organizer", "f00d"], ["lab", "763a6c34"], ["vex", "aa11"]]);
      expect(roleOf({ sessionId: "f00d", name: "renamed" }, book.roles())).toBe("organizer");
      expect(roleOf({ sessionId: "e283aec6", name: "renamed" }, book.roles())).toBeUndefined();
    });
  });

  it("keeps an ID only in roles.json, and puts an ID only in a file after the roles of roles.json, by ID", () => {
    const files = { "roles.json": registry, "roles/zeta.json": { id: "zeta", status: "active" }, "roles/maker.json": { id: "maker", status: "active", session: { id: "bb22", name: "maker" } } };
    withRegistry(files, (book) => {
      expect(book.roles().map((role) => role.id)).toEqual(["organizer", "lab", "vex", "maker", "zeta"]);
      expect(roleOf({ sessionId: "bb22", name: "x" }, book.roles())).toBe("maker");
      expect(roleOf({ sessionId: "aa11", name: "x" }, book.roles())).toBe("vex");
    });
  });

  it("reads the role files without roles.json, and roles.json without the folder of the role files", () => {
    withRegistry({ "roles/maker.json": { id: "maker" } }, (book) => expect(book.roles().map((role) => role.id)).toEqual(["maker"]));
    withRegistry({ "roles.json": registry }, (book) => expect(book.roles().map((role) => role.id)).toEqual(["organizer", "lab", "vex"]));
    withRegistry({}, (book) => expect(book.roles()).toEqual([]));
  });

  it("skips a bad role file, and the entry in roles.json then applies", () => {
    const files = {
      "roles.json": registry,
      "roles/vex.json": "{ broken",
      "roles/other.json": { id: "not-other" },
      "roles/Bad_Name.json": { id: "Bad_Name" },
      "roles/list.json": [{ id: "list" }],
      "roles/.hidden.json": { id: "hidden" },
      "roles/.x.tmp": "temp",
      "roles/notes.txt": "{}",
    };
    withRegistry(files, (book) => {
      expect(book.roles().map((role) => [role.id, role.sessionId])).toEqual([["organizer", "e283aec6"], ["lab", "763a6c34"], ["vex", "aa11"]]);
    });
  });

  it("reads the role files when roles.json is not JSON", () => {
    withRegistry({ "roles.json": "{ broken", "roles/maker.json": { id: "maker" } }, (book) => expect(book.roles().map((role) => role.id)).toEqual(["maker"]));
  });

  it("keeps a role that a file retired, and roleOf() does not match it", () => {
    const file = { id: "vex", status: "retired", session: { name: "vex", id: "aa11" } };
    withRegistry({ "roles.json": registry, "roles/vex.json": file }, (book) => {
      expect(book.roles().find((role) => role.id === "vex")?.status).toBe("retired");
      expect(roleOf({ sessionId: "aa11", name: "vex" }, book.roles())).toBeUndefined();
    });
  });

  it("keeps the roles until a role file changes, and reads them again after a new, changed or removed file", () => {
    withRegistry({ "roles.json": registry }, (book, dir) => {
      const first = book.roles();
      expect(book.roles()).toBe(first);
      mkdirSync(join(dir, "roles"));
      writeFileSync(join(dir, "roles", "maker.json"), JSON.stringify({ id: "maker" }));
      expect(book.roles().map((role) => role.id)).toEqual(["organizer", "lab", "vex", "maker"]);
      const second = book.roles();
      expect(book.roles()).toBe(second);
      writeFileSync(join(dir, "roles", "maker.json"), JSON.stringify({ id: "maker", status: "paused" }));
      expect(book.roles().find((role) => role.id === "maker")?.status).toBe("paused");
      rmSync(join(dir, "roles", "maker.json"));
      expect(book.roles().map((role) => role.id)).toEqual(["organizer", "lab", "vex"]);
    });
  });

  it("reads the two sources again after a role file that is not JSON", () => {
    withRegistry({ "roles.json": registry, "roles/vex.json": "{ broken" }, (book) => {
      const first = book.roles();
      expect(book.roles()).not.toBe(first);
      expect(book.roles()).toEqual(first);
    });
  });
});

describe("parseRoleFile and mergeRoles", () => {
  it("gives the role of a file only when its ID is the name of the file and a role ID", () => {
    expect(parseRoleFile("maker", JSON.stringify({ id: "maker", session: { id: "bb22" } }))).toEqual({ id: "maker", status: null, sessionId: "bb22", sessionName: null });
    expect(parseRoleFile("maker", JSON.stringify({ id: "other" }))).toBeUndefined();
    for (const name of ["Maker", "a--b", "a-", "-a", "1a", "a".repeat(65)]) expect(parseRoleFile(name, JSON.stringify({ id: name }))).toBeUndefined();
    expect(parseRoleFile("a".repeat(64), JSON.stringify({ id: "a".repeat(64) }))?.id).toBe("a".repeat(64));
    expect(() => parseRoleFile("maker", "{ broken")).toThrow();
  });

  it("keeps the first of two entries with the same ID", () => {
    const role = (id: string, status: string): Role => ({ id, status, sessionId: null, sessionName: null });
    expect(mergeRoles([role("a", "retired"), role("a", "active")], []).map((entry) => entry.status)).toEqual(["retired"]);
  });
});

describe("isLoopback", () => {
  it("knows the loopback addresses of IPv4 and IPv6", () => {
    for (const address of ["127.0.0.1", "127.1.2.3", "::1", "::ffff:7f00:1", "::ffff:127.0.0.1"]) expect(isLoopback(address)).toBe(true);
    for (const address of ["0.0.0.0", "::", "192.168.1.5", "::ffff:c0a8:105", "fe80::1"]) expect(isLoopback(address)).toBe(false);
  });
});
