import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { isStatusLineShell, OWNER_START_BUDGET, OwnerStartCounter, type OwnerStart, type OwnerStartReport } from "./owner-start-budget.ts";
import { msFiletime, openStartLog, ownerStartBudget, StartLogWriter, type StartOwner, type StartRow } from "./start-log.ts";

const T0 = Date.UTC(2026, 10, 16, 7, 0, 0);
const MINUTE = 60_000;
const SESSION = "session:shop";
const CLAUDE = "C:\\Users\\me\\claude.exe";
const GIT = "C:\\Program Files\\Git\\cmd\\git.exe";
const BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const CONHOST = "C:\\Windows\\System32\\conhost.exe";
const NODE = "C:\\nodejs\\node.exe";
const GH = "C:\\Program Files\\GitHub CLI\\gh.exe";
const STATUS_LINE = "bash -c 'node scripts/status-line.ts'";
const LOOP = "bash -c 'source ~/shell-snapshots/snapshot-1.sh && eval \"for n in 1 2 3; do gh pr view $n; done\"'";

/** The next pid of a fixture. Each start has its own pid. */
let pid = 100;

function row(at: number, ppid: number, image: string, command: string, parentCommand: string): OwnerStart<string> & { readonly pid: number } {
  pid += 1;
  return { at, pid, ppid, created: `c${pid}`, image, command, parentCommand, owner: SESSION, adopted: false };
}

/** One check of the harness: a git with its console host, and a refresh of the status line with its node and its console host. */
function harnessRound(at: number, claude: number): OwnerStart<string>[] {
  const git = row(at, claude, GIT, "git rev-parse --abbrev-ref HEAD", CLAUDE);
  const shell = row(at, claude, BASH, STATUS_LINE, CLAUDE);
  const node = row(at, shell.pid, NODE, "node scripts/status-line.ts", STATUS_LINE);
  return [git, row(at, git.pid, CONHOST, "conhost 0x4", "git"), shell, node, row(at, shell.pid, CONHOST, "conhost 0x4", STATUS_LINE)];
}

function report(rows: readonly OwnerStart<string>[], budget?: number): OwnerStartReport {
  const counter = new OwnerStartCounter<string>(T0, (key) => key);
  for (const each of rows) counter.start(each);
  return counter.result(T0 + 10 * MINUTE, budget);
}

const claude: OwnerStart<string> = { at: T0 - MINUTE, pid: 1, ppid: 0, created: "c1", image: CLAUDE, command: CLAUDE, parentCommand: null, owner: SESSION, adopted: true };

/** A session with only harness starts: 1,000 rounds of 5 starts in 10 minutes, 500 starts a minute. */
const harnessOnly = (): OwnerStart<string>[] => [claude, ...Array.from({ length: 1000 }, (_, index) => harnessRound(T0 + index * 500, 1)).flat()];

/** A tool call with a loop of 700 gh calls in 7 minutes. */
function ghLoop(): OwnerStart<string>[] {
  const shell = row(T0, 1, BASH, LOOP, CLAUDE);
  return [claude, shell, ...Array.from({ length: 700 }, (_, index) => row(T0 + index * 600, shell.pid, GH, `gh pr view ${index}`, LOOP))];
}

describe("the start budget of each owner", () => {
  it("gives no finding for a session with only harness starts, at any rate", () => {
    const { owners, findings } = report(harnessOnly());
    expect(owners).toEqual([{ owner: SESSION, starts: 0, harness: 5000, peakPerMinute: 0, peakAt: T0 }]);
    expect(findings).toEqual([]);
  });

  it("gives one finding for a loop of gh calls, with its program and its caller", () => {
    const { findings } = report([...harnessOnly(), ...ghLoop()]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ owner: SESSION, starts: 701, harness: 5000, peakPerMinute: 70.1, windows: 1 });
    expect(findings[0]?.programs).toEqual([{ text: "gh", starts: 700 }, { text: "bash", starts: 1 }]);
    expect(findings[0]?.callers[0]).toEqual({ text: LOOP, starts: 700 });
  });

  it("knows the harness by the command line of the parent when the log does not have the parent", () => {
    const git = row(T0, 1, GIT, "git status", '"C:\\Users\\me\\claude.exe" --resume');
    expect(report([git, row(T0, git.pid, CONHOST, "conhost 0x4", "git status")]).owners[0]).toMatchObject({ starts: 0, harness: 2 });
  });

  it("counts a git under a shell of the session, and a new process with the pid of an ended harness process", () => {
    const counter = new OwnerStartCounter<string>(T0, (key) => key);
    const git = row(T0, 1, GIT, "git status", CLAUDE);
    counter.start(claude);
    counter.start(git);
    counter.exit(git.pid, git.created);
    const shell: OwnerStart<string> = { ...row(T0 + 1, 1, BASH, LOOP, CLAUDE), pid: git.pid };
    counter.start(shell);
    counter.start(row(T0 + 2, shell.pid, GIT, "git log", LOOP));
    expect(counter.result(T0 + 3).owners[0]).toMatchObject({ starts: 2, harness: 1 });
  });

  it("holds the budget in each window of 10 minutes, and gives no finding at the budget", () => {
    const starts = (count: number): OwnerStart<string>[] => Array.from({ length: count }, () => row(T0 + 15 * MINUTE, 7, NODE, "node a.ts", "bash"));
    expect(report(starts(OWNER_START_BUDGET * 10)).findings).toEqual([]);
    expect(report(starts(OWNER_START_BUDGET * 10 + 1)).findings).toMatchObject([{ windows: 1, peakAt: T0 + 10 * MINUTE }]);
    expect(report(starts(11), 1).findings).toHaveLength(1);
  });

  it("does not count an adoption, and gives the starts with no owner apart", () => {
    const start = row(T0, 7, NODE, "node a.ts", "bash");
    expect(report([{ ...start, adopted: true }, { ...start, owner: null }])).toMatchObject({ owners: [], unowned: 1, findings: [] });
  });

  it("does not take a tool call that names the status line file for the status line", () => {
    expect(isStatusLineShell("bash", STATUS_LINE)).toBe(true);
    expect(isStatusLineShell("bash", "bash -c 'f=~/.usage/status-line.cache; read -r line < $f'")).toBe(true);
    expect(isStatusLineShell("bash", "bash -c 'source ~/shell-snapshots/snapshot-1.sh && eval \"cat scripts/status-line.ts\"'")).toBe(false);
    expect(isStatusLineShell("node", "node scripts/status-line.ts")).toBe(false);
    expect(isStatusLineShell("bash", null)).toBe(false);
  });

  it("reads the owner, the tree and the exits from the start log", () => {
    const folder = mkdtempSync(join(tmpdir(), "headroom-owner-budget-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const path = join(folder, "starts.db");
    const starts: StartRow[] = [...harnessRound(T0, 1), ...ghLoop().slice(1)].map((each) => ({
      at: each.at,
      key: 1,
      pid: each.pid,
      ppid: each.ppid,
      created: msFiletime(each.at - 30),
      image: each.image,
      command: each.command,
      parentCommand: each.parentCommand,
      reuseMs: null,
    }));
    const owners: StartOwner[] = starts.map((each) => ({ key: 1, pid: each.pid, at: each.at, owner: SESSION, kind: "session" }));
    const writer = new StartLogWriter(path, { now: () => T0 });
    writer.write(starts, [], owners);
    writer.close();
    const db = openStartLog(path);
    onTestFinished(() => db.close());
    const read = ownerStartBudget(db, 24 * 60 * MINUTE);
    expect(read?.owners).toEqual([{ owner: SESSION, starts: 701, harness: 5, peakPerMinute: 70.1, peakAt: T0 }]);
    expect(read?.findings).toHaveLength(1);
    expect(ownerStartBudget(db, 24 * 60 * MINUTE, 100)?.findings).toEqual([]);
  });
});
