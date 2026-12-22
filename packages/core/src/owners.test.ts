import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { linuxSampler } from "./linux.ts";
import { attribute, childrenOf, fileTimeMs, isParent, jobTreeMb, kernelOwners, liveSessions, programOfCommand, readSessions, titleOf, treeMb, unattributedMb, unattributedRow } from "./owners.ts";
import type { ProcessInfo } from "./types.ts";

const p = (pid: number, ppid: number, name: string, privateMb: number): ProcessInfo => ({ pid, ppid, name, privateMb, workingMb: privateMb / 2 });

const processes: ProcessInfo[] = [
  p(1, 0, "explorer.exe", 100),
  p(10, 1, "Code.exe", 300),
  p(11, 10, "claude.exe", 900),
  p(12, 11, "node.exe", 50),
  p(13, 12, "node.exe", 40),
  p(20, 1, "chrome.exe", 500),
  p(21, 20, "chrome.exe", 200),
  p(30, 4, "vmmemWSL", 800),
  p(40, 10, "node.exe", 60),
  p(50, 99, "mystery.exe", 10),
];

describe("attribute", () => {
  it("gives each process tree to its session, its rule or other", () => {
    const sessions = [{ pid: 11, name: "shop", sessionId: "s1", status: "busy", cwd: null }];
    const memory = { totalMb: 0, availableMb: 0, commitMb: 0, commitLimitMb: 0, kernelPagedMb: 1000, kernelNonpagedMb: 5000 };
    const { owners, ownerOf } = attribute(processes, sessions, memory);
    expect(ownerOf.get(13)).toBe("session:shop");
    expect(ownerOf.get(21)).toBe("browser");
    expect(ownerOf.get(30)).toBe("docker");
    expect(ownerOf.get(40)).toBe("editor");
    expect(ownerOf.get(50)).toBe("other");
    expect(owners[0]).toEqual({ owner: "kernel", kind: "kernel", privateMb: 6000, workingMb: 6000, processes: 0 });
    expect(owners.find((owner) => owner.owner === "session:shop")).toMatchObject({ privateMb: 990, processes: 3 });
  });

  it("gives the process tree of a gateway server to mcp:<name>", () => {
    const { owners, ownerOf } = attribute(processes, [], undefined, undefined, new Map([[40, "vex"]]));
    expect(ownerOf.get(40)).toBe("mcp:vex");
    expect(ownerOf.get(10)).toBe("editor");
    expect(owners.find((owner) => owner.owner === "mcp:vex")).toMatchObject({ kind: "mcp", privateMb: 60, processes: 1 });
  });

  it("follows a parent only when it started at or before its child, so a parent ID in use again does not decide the owner (H29)", () => {
    const at = (info: ProcessInfo, startedAt: number): ProcessInfo => ({ ...info, startedAt });
    const sessions = [{ pid: 11, name: "client", sessionId: "s1", status: "busy", cwd: null }];
    // The session started at 5000. The real parent of 61 and 62 ended, and the session got its ID later.
    const tree = [
      at(p(11, 1, "claude.exe", 900), 5000),
      at(p(12, 11, "bash.exe", 5), 6000),
      at(p(61, 11, "gh.exe", 5), 4000),
      at(p(62, 11, "chrome.exe", 5), 4000),
      at(p(63, 61, "tr.exe", 1), 4500),
      p(64, 11, "base64.exe", 1),
    ];
    const { ownerOf } = attribute(tree, sessions);
    expect(ownerOf.get(12)).toBe("session:client");
    // The process goes to the owner of its own part of the tree: no owner, or its own rule.
    expect(ownerOf.get(61)).toBe("other");
    expect(ownerOf.get(62)).toBe("browser");
    expect(ownerOf.get(63)).toBe("other");
    // Without a start, the link counts, as before.
    expect(ownerOf.get(64)).toBe("session:client");
    expect(isParent(tree[0] as ProcessInfo, tree[1] as ProcessInfo)).toBe(true);
    expect(isParent(tree[0] as ProcessInfo, tree[2] as ProcessInfo)).toBe(false);
    // The tree of a process and the leases follow the same rule.
    expect(treeMb(11, tree)).toBe(906);
    expect([...(childrenOf(tree).get(11) ?? [])].map((info) => info.pid)).toEqual([12, 64]);
  });

  it("follows no parent with no start from a child with a start, so a new process between the two reads does not decide the owner (H212)", () => {
    const at = (info: ProcessInfo, startedAt: number): ProcessInfo => ({ ...info, startedAt });
    // The case of 2026-11-19: the sampler reads the starts, then the list. The parent of wininit.exe and csrss.exe ended at
    // the boot. A new process of the session ci got its ID between the two reads, so the read has no start of it.
    const sessions = [{ pid: 25976, name: "ci", sessionId: "s1", status: "busy", cwd: null }];
    const tree = [
      at(p(4, 0, "System", 0), 0),
      at(p(25976, 4, "claude.exe", 900), 5_000),
      p(1604, 25976, "node.exe", 30),
      at(p(1832, 1604, "wininit.exe", 2), 1_000),
      at(p(1616, 1604, "csrss.exe", 3), 1_000),
      at(p(1900, 1832, "services.exe", 10), 1_001),
      at(p(2200, 1900, "svchost.exe", 4000), 1_002),
      p(1700, 1604, "conhost.exe", 1),
    ];
    const { owners, ownerOf } = attribute(tree, sessions);
    expect(ownerOf.get(1604)).toBe("session:ci");
    expect([1832, 1616, 1900, 2200].map((pid) => ownerOf.get(pid))).toEqual(["other", "other", "other", "system"]);
    // Two processes with no start: the link counts, because the reads cannot compare them.
    expect(ownerOf.get(1700)).toBe("session:ci");
    expect(isParent(tree[2] as ProcessInfo, tree[3] as ProcessInfo)).toBe(false);
    expect(isParent(tree[2] as ProcessInfo, tree[7] as ProcessInfo)).toBe(true);
    expect(isParent(tree[1] as ProcessInfo, tree[2] as ProcessInfo)).toBe(true);
    expect(owners.find((owner) => owner.owner === "session:ci")).toMatchObject({ privateMb: 931, processes: 3 });
    expect(owners.find((owner) => owner.owner === "system")).toMatchObject({ privateMb: 4000, processes: 2 });
  });


  it("gives no owner from a session file whose ID is in use by another process (H205)", () => {
    const at = (info: ProcessInfo, startedAt: number): ProcessInfo => ({ ...info, startedAt });
    // The case of 2026-11-18: the file of the session systems survived a bugcheck. After the boot, the main process of
    // VS Code got its ID 21392. VS Code hosts the terminal of the session shop and an idle shell.
    const sessions = [
      { pid: 21392, name: "systems", sessionId: "s1", status: "idle", cwd: null, startedAt: 1_000 },
      { pid: 30, name: "shop", sessionId: "s2", status: "busy", cwd: null, startedAt: 9_200 },
      { pid: 40, name: "systems", sessionId: "s3", status: "busy", cwd: null, startedAt: 9_500 },
    ];
    const tree = [
      at(p(1, 0, "explorer.exe", 100), 8_000),
      at(p(21392, 1, "Code.exe", 300), 9_000),
      at(p(22, 21392, "Code.exe", 200), 9_001),
      at(p(23, 22, "OpenConsole.exe", 5), 9_100),
      at(p(24, 23, "bash.exe", 5), 9_101),
      at(p(30, 24, "claude.exe", 900), 9_200),
      at(p(31, 30, "node.exe", 50), 9_300),
      at(p(25, 22, "OpenConsole.exe", 5), 9_110),
      at(p(26, 25, "bash.exe", 5), 9_111),
      at(p(40, 1, "claude.exe", 800), 9_500),
      at(p(41, 40, "node.exe", 70), 9_600),
    ];
    const { owners, ownerOf, sessionOf } = attribute(tree, sessions);
    expect(ownerOf.get(21392)).toBe("editor");
    expect(ownerOf.get(26)).toBe("editor");
    expect(ownerOf.get(24)).toBe("editor");
    expect(ownerOf.get(31)).toBe("session:shop");
    expect(ownerOf.get(41)).toBe("session:systems");
    expect(sessionOf.get(26)).toBeUndefined();
    expect(sessionOf.get(41)).toEqual({ name: "systems", id: "s3" });
    expect(owners.find((owner) => owner.owner === "session:systems")).toMatchObject({ privateMb: 870, processes: 2 });
    expect(owners.find((owner) => owner.owner === "editor")).toMatchObject({ privateMb: 520, processes: 6 });
    // Without the check, the old file gives the whole tree of VS Code to systems.
    const stale = attribute(tree, sessions.map((session) => (session.pid === 21392 ? { ...session, startedAt: 9_000 } : session)));
    expect(stale.ownerOf.get(26)).toBe("session:systems");
  });

  it("survives a cycle in the parents", () => {
    const { ownerOf } = attribute([p(1, 2, "a.exe", 1), p(2, 1, "b.exe", 1)], []);
    expect(ownerOf.get(1)).toBe("other");
  });

  it("gives a Node process with a title under the system, and its descendants, to service:<title>", () => {
    const titled = (pid: number, ppid: number, title: string): ProcessInfo => ({ ...p(pid, ppid, "node.exe", 70), title });
    const list = [
      p(60, 0, "svchost.exe", 20),
      p(61, 60, "conhost.exe", 5),
      titled(62, 61, "headroom-daemon"),
      p(63, 62, "netsh.exe", 3),
      titled(64, 62, "headroom-mcp-vex"),
      ...processes,
      titled(14, 12, "headroom-cli"),
      titled(41, 10, "local-site"),
      titled(70, 999, "headroom-cli"),
    ];
    const sessions = [{ pid: 11, name: "shop", sessionId: "s1", status: null, cwd: null }];
    const { owners, ownerOf } = attribute(list, sessions, undefined, undefined, new Map([[64, "vex"]]));
    // The title is nearer than the rule of svchost.
    expect(ownerOf.get(62)).toBe("service:headroom-daemon");
    expect(ownerOf.get(63)).toBe("service:headroom-daemon");
    expect(ownerOf.get(61)).toBe("system");
    // A server of the gateway and a session win over a title.
    expect(ownerOf.get(64)).toBe("mcp:vex");
    expect(ownerOf.get(14)).toBe("session:shop");
    // A title replaces only the rule system. An orphan with a title stays other.
    expect(ownerOf.get(41)).toBe("editor");
    expect(ownerOf.get(70)).toBe("other");
    expect(owners.find((owner) => owner.owner === "service:headroom-daemon")).toMatchObject({ kind: "service", privateMb: 73, processes: 2 });
  });

  it("gives each minimal process of Windows its own owner, and sums the owners with the kernel owners (H49)", () => {
    // The values of a read on 2026-10-25: the system read gives the memory of these processes, with no open.
    const minimal: ProcessInfo[] = [
      { pid: 4, ppid: 0, name: "System", privateMb: 0, workingMb: 0 },
      { pid: 180, ppid: 4, name: "Registry", privateMb: 7, workingMb: 2 },
      { pid: 3140, ppid: 4, name: "Memory Compression", privateMb: 5, workingMb: 197 },
      { pid: 160, ppid: 4, name: "Secure System", privateMb: 0, workingMb: 113 },
      { pid: 2200, ppid: 900, name: "svchost.exe", privateMb: 3861, workingMb: 3071 },
      { pid: 900, ppid: 4, name: "services.exe", privateMb: 10, workingMb: 4 },
    ];
    const memory = { totalMb: 28_310, availableMb: 5959, commitMb: 37_992, commitLimitMb: 60_000, kernelPagedMb: 1500, kernelNonpagedMb: 4718, kernelPagedResidentMb: 766, cacheMb: 1913, driversMb: 60 };
    const { owners, ownerOf } = attribute(minimal, [], memory);
    expect(ownerOf.get(3140)).toBe("system:memory compression");
    expect(ownerOf.get(180)).toBe("system:registry");
    expect(ownerOf.get(160)).toBe("system:secure system");
    expect(ownerOf.get(2200)).toBe("system");
    expect(owners.find((owner) => owner.owner === "system:memory compression")).toEqual({ owner: "system:memory compression", kind: "system", privateMb: 5, workingMb: 197, processes: 1 });
    expect(owners.find((owner) => owner.owner === "system")).toMatchObject({ privateMb: 3871, workingMb: 3075, processes: 3 });
    // The owners in RAM: the processes 3387 MB, the kernel 5484 MB, the cache 1913 MB and the drivers 60 MB.
    expect(owners.reduce((sum, owner) => sum + owner.workingMb, 0)).toBe(10_844);
    expect(unattributedMb(memory, owners)).toBe(28_310 - 5959 - 10_844);
  });

  it("gives Windows Search and Defender their own owners, with the filter hosts of the indexer (H50)", () => {
    const readers: ProcessInfo[] = [
      { pid: 900, ppid: 4, name: "services.exe", privateMb: 10, workingMb: 4 },
      { pid: 5100, ppid: 900, name: "SearchIndexer.exe", privateMb: 180, workingMb: 120 },
      { pid: 5120, ppid: 5100, name: "SearchProtocolHost.exe", privateMb: 20, workingMb: 15 },
      { pid: 5130, ppid: 5100, name: "SearchFilterHost.exe", privateMb: 12, workingMb: 9 },
      { pid: 3300, ppid: 900, name: "MsMpEng.exe", privateMb: 400, workingMb: 310 },
      { pid: 3310, ppid: 900, name: "NisSrv.exe", privateMb: 8, workingMb: 6 },
      { pid: 2200, ppid: 900, name: "svchost.exe", privateMb: 50, workingMb: 40 },
    ];
    const { owners, ownerOf } = attribute(readers, []);
    expect([5100, 5120, 5130].map((pid) => ownerOf.get(pid))).toEqual(["system:search", "system:search", "system:search"]);
    expect([3300, 3310].map((pid) => ownerOf.get(pid))).toEqual(["system:defender", "system:defender"]);
    expect(ownerOf.get(2200)).toBe("system");
    expect(owners.find((owner) => owner.owner === "system:search")).toEqual({ owner: "system:search", kind: "system", privateMb: 212, workingMb: 144, processes: 3 });
  });
});

describe("liveSessions (H205)", () => {
  const session = (pid: number, startedAt?: number) => ({ pid, name: `s${pid}`, sessionId: `id${pid}`, status: null, cwd: null, ...(startedAt === undefined ? {} : { startedAt }) });

  it("keeps a file whose process has its start, and drops a file whose ID is in use by a process with another start", () => {
    const live = liveSessions([session(1, 5_000), session(2, 5_000), session(3, 5_000)], [
      { pid: 1, startedAt: 5_000 },
      { pid: 2, startedAt: 9_000 },
      { pid: 3, startedAt: 5_001 },
    ]);
    expect(live.map((each) => each.pid)).toEqual([1, 3]);
  });

  it("keeps a file with no start, a file whose process has no start and a file with no process in the read", () => {
    const live = liveSessions([session(1), session(2, 5_000), session(3, 5_000)], [{ pid: 1, startedAt: 7_000 }, { pid: 2, startedAt: undefined }]);
    expect(live.map((each) => each.pid)).toEqual([1, 2, 3]);
  });

  it("matches the start of a Windows session file that readSessions reads from procStart", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-live-sessions-"));
    // The file of the organizer on 2026-11-18. After the boot, the process with its ID was XboxService.exe.
    writeFileSync(join(dir, "7004.json"), JSON.stringify({ pid: 7004, sessionId: "a", name: "organizer", procStart: "134394750622615681", pidDomain: "win32:host" }));
    const [file] = readSessions(dir);
    expect(liveSessions(readSessions(dir), [{ pid: 7004, startedAt: file?.startedAt }])).toHaveLength(1);
    expect(liveSessions(readSessions(dir), [{ pid: 7004, startedAt: (file?.startedAt ?? 0) + 3_600_000 }])).toHaveLength(0);
  });
});

describe("unattributedMb (H49)", () => {
  const memory = { totalMb: 28_000, availableMb: 6000 };

  it("gives the memory in use less the memory in RAM of the owners", () => {
    const owners = [
      { owner: "kernel", kind: "kernel" as const, privateMb: 6000, workingMb: 5400, processes: 0 },
      { owner: "browser", kind: "browser" as const, privateMb: 2700, workingMb: 1600, processes: 40 },
      { owner: "docker (VM)", kind: "docker" as const, privateMb: 2200, workingMb: 1400, processes: 3 },
    ];
    expect(unattributedMb(memory, owners)).toBe(22_000 - 8400);
    expect(unattributedMb(memory, [])).toBe(22_000);
  });

  it("gives a negative value when the owners count more than the memory in use", () => {
    expect(unattributedMb(memory, [{ workingMb: 23_000 }])).toBe(-1000);
  });
});

describe("unattributedRow (H49)", () => {
  const mb = (value: number): string => (Math.abs(value) >= 1024 ? `${(value / 1024).toFixed(1)} GB` : `${Math.round(value)} MB`);

  it("gives the row of the table of the owners, with no private memory", () => {
    expect(unattributedRow(4200, mb)).toBe(`  ${"unattributed".padEnd(32)}         -    4.1 GB  in use, in no owner: mostly the pages that processes share`);
    expect(unattributedRow(-600, mb)).toContain("-600 MB  the owners count more than the memory in use");
  });

  it("gives no row without an amount, for example from a daemon of an older version", () => {
    expect(unattributedRow(null, mb)).toBeNull();
    expect(unattributedRow(undefined, mb)).toBeNull();
  });
});

describe("titleOf", () => {
  it("reads the option --title of a Node command line", () => {
    expect(titleOf("C:\\nvm4w\\nodejs\\node.exe --title=local-site C:\\site\\cli.ts serve")).toBe("local-site");
    expect(titleOf('"C:\\Program Files\\nodejs\\node.exe" --title "my server" app.js')).toBe("my server");
    expect(titleOf('node.exe "--title=quoted" app.js')).toBe("quoted");
    expect(titleOf("node.exe app.js")).toBeNull();
    expect(titleOf("node.exe --title= app.js")).toBeNull();
    expect(titleOf("node.exe --titles=x app.js")).toBeNull();
  });
});

describe("kernelOwners", () => {
  const memory = { totalMb: 28_000, availableMb: 7000, commitMb: 31_000, commitLimitMb: 80_000, kernelPagedMb: 1482, kernelNonpagedMb: 1433 };

  it("gives the pools in RAM, the file cache and the drivers when the platform gives them", () => {
    expect(kernelOwners({ ...memory, kernelPagedResidentMb: 1278, cacheMb: 10_100, driversMb: 60 })).toEqual([
      { owner: "kernel", kind: "kernel", privateMb: 2915, workingMb: 2711, processes: 0 },
      { owner: "kernel:cache", kind: "kernel", privateMb: 10_100, workingMb: 10_100, processes: 0 },
      { owner: "kernel:drivers", kind: "kernel", privateMb: 60, workingMb: 60, processes: 0 },
    ]);
  });

  it("gives the locked pages, the PFN database and the page tables of Windows 11 22H2 and later (H49)", () => {
    const owners = kernelOwners({ ...memory, kernelPagedResidentMb: 1278, cacheMb: 1913, driversMb: 60, driverLockedMb: 410, pfnDatabaseMb: 336, pageTablesMb: 148 });
    expect(owners.map((owner) => [owner.owner, owner.workingMb])).toEqual([
      ["kernel", 2711],
      ["kernel:cache", 1913],
      ["kernel:drivers", 60],
      ["kernel:driver locked", 410],
      ["kernel:pfn database", 336],
      ["kernel:page tables", 148],
    ]);
  });

  it("gives only the pools without the amounts in RAM", () => {
    expect(kernelOwners(memory)).toEqual([{ owner: "kernel", kind: "kernel", privateMb: 2915, workingMb: 2915, processes: 0 }]);
  });
});

describe("treeMb", () => {
  it("sums a process and its descendants", () => {
    expect(treeMb(11, processes)).toBe(990);
    expect(treeMb(999, processes)).toBe(0);
  });
});

describe("jobTreeMb (H187)", () => {
  it("measures a job by its tree, and gives no measure for a missing process or a tree that starts containers", () => {
    expect(jobTreeMb(11, processes)).toBe(990);
    expect(jobTreeMb(999, processes)).toBeNull();
    const stack = [p(20, 1, "node.exe", 60), p(21, 20, "docker.exe", 30), p(22, 21, "docker-compose.exe", 20)];
    expect(jobTreeMb(20, stack)).toBeNull();
    expect(jobTreeMb(21, stack)).toBeNull();
    expect(jobTreeMb(20, [p(20, 1, "node.exe", 60), p(23, 20, "vitest.exe", 40)])).toBe(100);
  });
});

describe("readSessions", () => {
  it("reads the session files and skips the bad ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-"));
    writeFileSync(join(dir, "11.json"), JSON.stringify({ pid: 11, sessionId: "abcdef12-0000", name: "shop", status: "idle", cwd: "C:\\x" }));
    writeFileSync(join(dir, "12.json"), JSON.stringify({ pid: 12, sessionId: "1234567890" }));
    writeFileSync(join(dir, "13.json"), "{ not json");
    const sessions = readSessions(dir).sort((a, b) => a.pid - b.pid);
    expect(sessions).toEqual([
      { pid: 11, name: "shop", sessionId: "abcdef12-0000", status: "idle", cwd: "C:\\x" },
      { pid: 12, name: "12345678", sessionId: "1234567890", status: null, cwd: null },
    ]);
    expect(readSessions(join(dir, "missing"))).toEqual([]);
  });

  it("reads the start of the process of a Windows session file from procStart (H46)", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-"));
    // 134373587570538346 is a FILETIME: 2026-10-24 in units of 100 nanoseconds since 1601-01-01.
    writeFileSync(join(dir, "a.json"), JSON.stringify({ pid: 15, sessionId: "s", name: "crawler", procStart: "134373587570538346", pidDomain: "win32:host" }));
    writeFileSync(join(dir, "b.json"), JSON.stringify({ pid: 16, sessionId: "t", name: "linux", procStart: "12345", pidDomain: "linux:host" }));
    const sessions = readSessions(dir).sort((a, b) => a.pid - b.pid);
    expect(sessions[0]?.startedAt).toBe(fileTimeMs(134373587570538346n));
    expect(sessions[0]?.startedAt).toBe(1_792_885_157_054);
    // With no start of the computer, the ticks of a Linux file give no start.
    expect(readSessions(dir, join(dir, "no-proc")).find((session) => session.pid === 16)?.startedAt).toBeUndefined();
  });

  it("reads the start of the process of a Linux session file, so the file of a crashed session does not name another program", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-"));
    const root = mkdtempSync(join(tmpdir(), "headroom-proc-"));
    writeFileSync(join(root, "stat"), "cpu  1 2 3\nbtime 1761300000\n");
    // The files of a.json and b.json have ticks of 10 ms after the start of the computer. The file c.json has no pidDomain.
    writeFileSync(join(dir, "a.json"), JSON.stringify({ pid: 15, sessionId: "s", name: "live", procStart: "6047479", pidDomain: "linux:id:pid:[4026531836]" }));
    writeFileSync(join(dir, "b.json"), JSON.stringify({ pid: 16, sessionId: "t", name: "crashed", procStart: "5000", pidDomain: "linux:id:pid:[4026531836]" }));
    writeFileSync(join(dir, "c.json"), JSON.stringify({ pid: 17, sessionId: "u", name: "old", procStart: "5000" }));
    const sessions = readSessions(dir, root).sort((a, b) => a.pid - b.pid);
    expect(sessions.map((session) => session.startedAt)).toEqual([1_761_300_000_000 + 60_474_790, 1_761_300_000_000 + 50_000, undefined]);
    // The process 16 is a new program that started later. Only the live session and the old file with no start stay.
    const processes = [15, 16, 17].map((pid) => ({ pid, startedAt: 1_761_300_000_000 + 60_474_790 }));
    expect(liveSessions(sessions, processes).map((session) => session.name)).toEqual(["live", "old"]);
  });

  it.runIf(process.platform === "linux")("gives the start that the sampler reads for the same process, from the ticks of the real /proc", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-"));
    const stat = readFileSync("/proc/self/stat", "utf8");
    const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    writeFileSync(join(dir, "a.json"), JSON.stringify({ pid: process.pid, sessionId: "s", procStart: ticks, pidDomain: "linux:id" }));
    expect(readSessions(dir)[0]?.startedAt).toBe(linuxSampler().processStart?.(process.pid));
  });
});

describe("programOfCommand (H266)", () => {
  it("gives the quoted program, or the text up to .exe, of the command line of a service", () => {
    expect(programOfCommand('"C:\Program Files\Tailscale\tailscaled.exe"')).toBe("C:\Program Files\Tailscale\tailscaled.exe");
    expect(programOfCommand('  "C:\Program Files\A B\b.exe" --flag "x y"')).toBe("C:\Program Files\A B\b.exe");
    expect(programOfCommand("C:\Windows\system32\svchost.exe -k rpcss -p")).toBe("C:\Windows\system32\svchost.exe");
    expect(programOfCommand("C:\Program Files\NoQuote\svc.EXE /run")).toBe("C:\Program Files\NoQuote\svc.EXE");
    expect(programOfCommand("driver.sys arg")).toBe("driver.sys");
    expect(programOfCommand('"unclosed')).toBeNull();
    expect(programOfCommand("   ")).toBeNull();
  });
});
