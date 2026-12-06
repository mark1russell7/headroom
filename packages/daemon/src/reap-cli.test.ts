import type { KeptProcess, ReapCandidate, ReapEntry, ReapResult, ShadowView } from "@headroom/core";
import { beforeEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { keptLines, NO_PROCESS, reapCommand, reapExit, reapListLines, reapLogLines, shadowLines, type ReapOutput } from "./reap-cli.ts";

const T0 = 1_800_000_000_000;
const COMMAND = "grep -c tool_use C:\\Users\\<you>\\.claude\\projects\\D--work-kestrel\\2b7e1c55-0d4f-4c1e-9a65-3f2f8f1d9c10.jsonl";
const KESTREL = { name: "kestrel", id: "6f1c-kestrel" };
const OTTER = { name: "otter", id: "9a2d-otter" };

const GREP: ReapCandidate = {
  pid: 27308,
  created: T0 - 12_600_000,
  name: "grep.exe",
  privateMb: 1536,
  ageMs: 12_600_000,
  owner: "session:kestrel",
  session: "kestrel",
  sessionId: "6f1c-kestrel",
  command: COMMAND,
};

const SHADOW: ShadowView = {
  auto: false,
  minMb: 500,
  minMs: 1_800_000,
  readers: ["grep", "rg", "sort", "findstr", "cat"],
  stdoutKnown: false,
  rows: [{ ...GREP, firstAt: T0, lastAt: T0 + 600_000, aboveSince: T0 - 1_900_000, samples: 61, peakMb: 1600, stdout: "unknown" }],
};

/** The case of 2026-11-19 (H214): a program of OneDrive with the record of a session, because a process of the session was its parent. */
const ONEDRIVE: KeptProcess = {
  pid: 40692,
  created: T0 - 7_200_000,
  name: "OneDrive.Sync.Service.exe",
  privateMb: 79,
  ageMs: 7_200_000,
  owner: "session:otter",
  session: "otter",
  sessionId: "9a2d-otter",
  command: "OneDrive.Sync.Service /silentConfig",
  keep: { kind: "app", detail: "onedrive", text: "a program of OneDrive" },
};

const WINLOGON: KeptProcess = {
  pid: 1928,
  created: T0 - 36_000_000,
  name: "winlogon.exe",
  privateMb: 3,
  ageMs: 36_000_000,
  owner: "other",
  session: null,
  sessionId: null,
  command: null,
  keep: { kind: "system", detail: "C:\\Windows\\System32\\winlogon.exe", text: "a program of Windows (winlogon.exe)" },
};

const ASKED: ReapResult = {
  pid: 27308,
  outcome: "asked",
  process: GREP,
  message: "grep.exe (pid 27308) belongs to the session kestrel. headroom does not stop the process of another session.",
  notice: "grep.exe (pid 27308) holds 1.5 GB of private memory. The session otter asks the session kestrel to stop it with: headroom reap 27308",
};

describe("headroom reap (H183)", () => {
  let calls: { path: readonly string[]; input: unknown }[];
  let lines: string[];
  let errors: string[];
  let answer: unknown;
  /** The answer of one procedure, by its path with dots. A path that is not in the map gets `answer`. */
  let answers: Map<string, unknown>;
  /** The procedures that the daemon does not have, for example a daemon of an older version. */
  let missing: Set<string>;
  let connection: Connection;
  const io = (): ReapOutput => ({ out: (text) => lines.push(text), err: (text) => errors.push(text) });

  beforeEach(() => {
    calls = [];
    lines = [];
    errors = [];
    answer = undefined;
    answers = new Map([["resources.reapKept", []]]);
    missing = new Set();
    connection = {
      endpoint: "http://127.0.0.1:0",
      call: async <T>(path: readonly string[], input: unknown): Promise<T> => {
        calls.push({ path, input });
        const key = path.join(".");
        if (missing.has(key)) throw new Error(`the daemon has no procedure ${key}`);
        return (answers.has(key) ? answers.get(key) : answer) as T;
      },
    };
  });

  it("refuses a wrong use with exit 2, and gives exit 1 when the daemon does not run", async () => {
    for (const argv of [["1", "2"], ["--shadow", "--log"], ["27308", "--shadow"], ["--all", "27308"], ["--all", "--log"], ["--kept", "27308"], ["--kept", "--log"], ["--kept", "--shadow"], ["x"], ["0"], ["-5"], ["--force"]]) {
      expect(await reapCommand(argv, connection, KESTREL, io())).toBe(2);
    }
    expect(calls).toEqual([]);
    expect(await reapCommand([], null, KESTREL, io())).toBe(1);
    expect(errors.at(-1)).toContain("headroom does not run");
  });

  it("refuses a process ID that is not only digits: Number() reads 0x10 as 16 and 1e3 as 1000", async () => {
    for (const argv of [["0x10"], ["1e3"], ["+12"], ["12.0"], ["0b11"], ["99999999999999999999"]]) {
      expect(await reapCommand(argv, connection, KESTREL, io())).toBe(2);
    }
    expect(calls).toEqual([]);
  });

  it("lists the orphans and marks the processes of the caller", async () => {
    answer = [GREP, { ...GREP, pid: 27400, privateMb: 600, session: "otter", sessionId: "9a2d-otter" }];
    expect(await reapCommand([], connection, KESTREL, io())).toBe(0);
    expect(calls).toEqual([
      { path: ["resources", "reapList"], input: { all: false } },
      { path: ["resources", "reapKept"], input: { all: false } },
    ]);
    // No process is kept, so the list has no section of kept processes.
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("2 processes have a parent that is proven gone. headroom reap <pid> stops a process of your session.");
    expect(lines[2]).toMatch(/^ {2}27308 +1\.5 GB {2}3 h 30 min +kestrel \(yours\) +grep -c tool_use /);
    expect(lines[2]).toContain("2b7e1c55-0d4f-4c1e-9a65-3f2f8f1d9c10.jsonl");
    expect(lines[3]).toMatch(/^ {2}27400 +600 MB .* otter +grep/);
    expect(lines[3]).not.toContain("(yours)");
    await reapCommand(["--all"], connection, null, io());
    expect(calls.slice(-2)).toEqual([
      { path: ["resources", "reapList"], input: { all: true } },
      { path: ["resources", "reapKept"], input: { all: true } },
    ]);
  });

  it("says when the list is empty", () => {
    expect(reapListLines([], null, false)).toEqual(["No process of a session has a parent that is proven gone."]);
    expect(reapListLines([], null, true)).toEqual(["No process has a parent that is proven gone."]);
    // Orphans that are no reap case (H214).
    expect(reapListLines([], null, false, 2)).toEqual(["No process of a session is a reap case."]);
    expect(reapListLines([], null, true, 1)).toEqual(["No process is a reap case."]);
    expect(keptLines([], false)).toEqual(["Each process of a session whose parent is proven gone is a reap case."]);
    expect(keptLines([], true)).toEqual(["Each process whose parent is proven gone is a reap case."]);
  });

  it("names each process that is no reap case below the list, with its reason (H214)", async () => {
    answers.set("resources.reapList", [GREP]);
    answers.set("resources.reapKept", [ONEDRIVE, WINLOGON]);
    expect(await reapCommand(["--all"], connection, KESTREL, io())).toBe(0);
    expect(lines.slice(0, 1)).toEqual(["1 process has a parent that is proven gone. headroom reap <pid> stops a process of your session."]);
    const at = lines.indexOf("2 processes are not a reap case: the parent is gone, but the process belongs to the system or to a known app.");
    expect(at).toBe(4);
    expect(lines[at - 1]).toBe("");
    expect(lines[at + 1]).toMatch(/^ {2}PID +PRIVATE {2}NAME +REASON$/);
    expect(lines[at + 2]).toMatch(/^ {2}40692 +79 MB {2}OneDrive\.Sync\.Service\.exe +a program of OneDrive$/);
    expect(lines[at + 3]).toMatch(/^ {2}1928 +\S+ MB {2}winlogon\.exe +a program of Windows \(winlogon\.exe\)$/);
    expect(lines).toHaveLength(at + 4);
  });

  it("lists only the processes that are no reap case with --kept, and their JSON with --json", async () => {
    answers.set("resources.reapKept", [ONEDRIVE]);
    expect(await reapCommand(["--kept"], connection, KESTREL, io())).toBe(0);
    expect(calls).toEqual([{ path: ["resources", "reapKept"], input: { all: false } }]);
    expect(lines).toEqual(keptLines([ONEDRIVE], false));
    expect(lines[0]).toBe("1 process is not a reap case: the parent is gone, but the process belongs to the system or to a known app.");
    lines = [];
    expect(await reapCommand(["--kept", "--all", "--json"], connection, KESTREL, io())).toBe(0);
    expect(calls.at(-1)).toEqual({ path: ["resources", "reapKept"], input: { all: true } });
    expect(JSON.parse(lines.join("\n"))).toEqual([ONEDRIVE]);
  });

  it("keeps the JSON of the list as the array of reap cases, with no call for the kept processes", async () => {
    answer = [GREP];
    answers.set("resources.reapKept", [ONEDRIVE]);
    expect(await reapCommand(["--json"], connection, KESTREL, io())).toBe(0);
    expect(calls).toEqual([{ path: ["resources", "reapList"], input: { all: false } }]);
    expect(JSON.parse(lines.join("\n"))).toEqual([GREP]);
  });

  it("prints the list with no section when the daemon is of a version with no list of kept processes", async () => {
    answer = [GREP];
    missing.add("resources.reapKept");
    expect(await reapCommand([], connection, KESTREL, io())).toBe(0);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("1 process has a parent that is proven gone. headroom reap <pid> stops a process of your session.");
    expect(errors).toEqual([]);
  });

  it("refuses the reap of a process of the system or of a known app, with the reason and exit 1 (H214)", async () => {
    const message = "OneDrive.Sync.Service.exe (pid 40692) is a program of OneDrive. headroom reap does not stop it.";
    answer = { pid: 40692, outcome: "kept", process: ONEDRIVE, message, notice: null } satisfies ReapResult;
    expect(await reapCommand(["40692"], connection, OTTER, io())).toBe(1);
    expect(errors).toEqual([message]);
    expect(lines).toEqual([]);
  });

  it("does not stop the process of another session: it prints the request that headroom recorded", async () => {
    answer = ASKED;
    expect(await reapCommand(["27308"], connection, OTTER, io())).toBe(0);
    expect(calls).toEqual([{ path: ["resources", "reap"], input: { pid: 27308, caller: OTTER } }]);
    expect(lines).toEqual([
      ASKED.message,
      "headroom has no path that sends a notice to one session. It recorded the request in the reap log. The text that it sends:",
      `  ${ASKED.notice}`,
    ]);
  });

  it("gives the exit code of each outcome", async () => {
    answer = { pid: 4242, outcome: "not-found", process: null, message: "No process has the ID 4242 at the last read.", notice: null } satisfies ReapResult;
    expect(await reapCommand(["4242"], connection, KESTREL, io())).toBe(NO_PROCESS);
    expect(errors).toEqual(["No process has the ID 4242 at the last read."]);
    const result = (outcome: ReapResult["outcome"]): ReapResult => ({ ...ASKED, outcome, notice: null });
    expect(reapExit(result("stopped"))).toBe(0);
    expect(reapExit(result("needs-owner"))).toBe(0);
    for (const outcome of ["not-orphan", "session", "headroom", "ended", "failed", "kept"] as const) expect(reapExit(result(outcome))).toBe(1);
  });

  it("shows the shadow log with its rule, and says when the writer test reads only the arguments", async () => {
    answer = SHADOW;
    expect(await reapCommand(["--shadow"], connection, KESTREL, io())).toBe(0);
    expect(calls).toEqual([{ path: ["resources", "reapShadow"], input: {} }]);
    expect(lines[0]).toContain("Automatic reap: off. In this version no rule stops a process.");
    expect(lines.join("\n")).toContain("a reader (grep, rg, sort, findstr, cat)");
    expect(lines.join("\n")).toContain("more than 500 MB of private memory for more than 30 min");
    expect(lines.join("\n")).toContain("the writer test reads only the arguments");
    expect(lines.join("\n")).toContain("27308    peak   1.6 GB  61 samples, 2027-01-15 08:00Z to 2027-01-15 08:10Z  kestrel  stdout unknown");
    expect(shadowLines({ ...SHADOW, stdoutKnown: true, rows: [] }).at(-1)).toBe("The shadow log is empty.");
  });

  it("shows the reap log, and the JSON of each view", async () => {
    const entry: ReapEntry = { at: T0, pid: 27308, created: GREP.created, name: "grep.exe", session: "kestrel", sessionId: "6f1c-kestrel", by: "otter", byId: "9a2d-otter", action: "asked", privateMb: 1536, command: COMMAND, result: "the text" };
    expect(reapLogLines([entry])).toEqual(["  2027-01-15 08:00Z  asked       grep.exe (27308)         1.5 GB  session kestrel, by otter: the text"]);
    expect(reapLogLines([])).toEqual(["The reap log is empty."]);
    answer = [entry];
    expect(await reapCommand(["--log", "--json"], connection, KESTREL, io())).toBe(0);
    expect(calls).toEqual([{ path: ["resources", "reapLog"], input: {} }]);
    expect(JSON.parse(lines.join("\n"))).toEqual([entry]);
  });
});
