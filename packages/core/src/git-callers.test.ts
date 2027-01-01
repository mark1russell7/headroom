import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commandLabel, MISSING_FETCH } from "./git-callers.ts";
import { ProcTree, type ProcFacts } from "./linux-proc-events.ts";
import { readGitStarts, Store } from "./store.ts";
import { TraceBook, type TraceContext, type TraceRoot } from "./trace.ts";

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 5, 8);

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
function storePath(): string {
  const folder = mkdtempSync(join(tmpdir(), "headroom-git-callers-"));
  folders.push(folder);
  return join(folder, "headroom.db");
}

describe("the label of a command line", () => {
  it.each([
    [["git", "status", "--porcelain"], "git status"],
    [["git", "-C", "/w/shop", "-c", "core.fsmonitor=false", "--no-optional-locks", "rev-parse", "HEAD"], "git rev-parse"],
    [["git", "-c", "fetch.negotiationAlgorithm=noop", "fetch", "origin", "--filter=blob:none", "--stdin"], MISSING_FETCH],
    [["git", "fetch", "origin"], "git fetch"],
    [["git"], "git"],
  ])("gives the subcommand of %j", (argv, label) => {
    expect(commandLabel("git", argv)).toBe(label);
  });

  it.each([
    [["node", "--no-warnings", "/w/shop/node_modules/@shop/checks/dist/cli.js", "check"], "node @shop/checks"],
    [["node", "/w/node_modules/.pnpm/vitest@5.0.0/node_modules/vitest/vitest.mjs", "run"], "node vitest"],
    [["node", "--import", "/w/hook.mjs", "scripts/build.ts", "--all"], "node build.ts"],
    [["node", "-e", "fetch('https://user:secret@example.com')"], "node -e"],
    [["node"], "node"],
  ])("gives the package or the script of %j", (argv, label) => {
    expect(commandLabel("node", argv)).toBe(label);
  });

  it("holds no address and no secret of a command", () => {
    const secret = "https://user:hunter2@example.com/shop.git";
    for (const argv of [["git", "clone", secret], ["git", secret], ["git", "-c", `http.extraHeader=${secret}`, "push", secret], ["git", `--git-dir=${secret}`, "log"]]) expect(commandLabel("git", argv)).not.toContain("hunter2");
    expect(commandLabel("bash", ["bash", "-c", secret])).toBeNull();
  });
});

interface Computer {
  readonly book: TraceBook;
  /** This function forks a process and gives it a command line. */
  readonly run: (pid: number, ppid: number, argv: readonly string[]) => void;
  /** This function gives a running process another command line, as `exec` does. */
  readonly change: (pid: number, argv: readonly string[]) => void;
}

/** This function gives a computer whose processes have command lines, with the book of the daemon behind the tree. */
function computer(): Computer {
  const live = new Map<number, ProcFacts>();
  const commands = new Map<number, readonly string[]>();
  const book = new TraceBook();
  const context: TraceContext = { leases: [], kindOf: new Map(), processes: [] };
  const tree = new ProcTree(
    (pid) => live.get(pid) ?? null,
    (event) => void book.add([event], context),
    (pid, name) => commandLabel(name, commands.get(pid) ?? []),
  );
  live.set(10, { name: "bash", created: 10, ended: false });
  const root: TraceRoot = { pid: 10, name: "bash", owner: "session:shop", kind: "session", lease: null };
  book.root(1, root, T0);
  tree.cover(1, 10, T0);
  const change = (pid: number, argv: readonly string[]): void => {
    live.set(pid, { name: argv[0] ?? "", created: pid, ended: false });
    commands.set(pid, argv);
    tree.add({ type: "exec", pid }, T0);
  };
  return {
    book,
    change,
    run: (pid, ppid, argv) => {
      live.set(pid, { name: live.get(ppid)?.name ?? "", created: pid, ended: false });
      tree.add({ type: "fork", ppid, task: pid, pid }, T0);
      change(pid, argv);
    },
  };
}

describe("the callers of the git starts", () => {
  it("counts each process under a git command for the outermost git command", () => {
    const { run, book } = computer();
    run(20, 10, ["git", "grep", "x", "HEAD"]);
    for (const pid of [30, 40, 50]) {
      run(pid, 20, ["git", "-c", "fetch.negotiationAlgorithm=noop", "fetch", "origin", "--stdin"]);
      run(pid + 1, pid, ["git", "index-pack", "--stdin"]);
    }
    const own = { hour: T0, owner: "session:shop" };
    expect(book.takeGitStarts()).toEqual([
      { ...own, caller: "bash", nested: false, command: "git grep", starts: 1 },
      { ...own, caller: "git grep", nested: true, command: MISSING_FETCH, starts: 3 },
      { ...own, caller: "git grep", nested: true, command: "git index-pack", starts: 3 },
    ]);
    // The counts go to the store one time.
    expect(book.takeGitStarts()).toEqual([]);
  });

  it("names the Node program, also when a shell became that program with a second exec", () => {
    const { run, change, book } = computer();
    run(20, 10, ["node", "scripts/check.ts"]);
    run(21, 20, ["git", "log"]);
    run(30, 10, ["sh", "/w/bin/checks"]);
    change(30, ["node", "/w/node_modules/checks/cli.js"]);
    run(31, 30, ["git", "log"]);
    run(32, 30, ["git", "log"]);
    expect(book.takeGitStarts().map(({ caller, starts }) => [caller, starts])).toEqual([
      ["node check.ts", 1],
      ["node checks", 2],
    ]);
  });
});

describe("the git starts of the store", () => {
  it("adds the counts of one hour, gives a window with the most starts first, and removes the old hours", () => {
    const path = storePath();
    const store = new Store(path);
    const row = { hour: T0, owner: "session:shop", caller: "node checks", nested: false, command: "git log", starts: 4 };
    const fetches = { ...row, caller: "git grep", nested: true, command: MISSING_FETCH, starts: 30 };
    store.addGitStarts([]);
    store.addGitStarts([row, { ...row, hour: T0 - HOUR, starts: 50 }]);
    store.addGitStarts([row, fetches]);
    expect(readGitStarts(path, T0, T0 + HOUR)).toEqual([fetches, { ...row, starts: 8 }]);
    store.pruneGitStarts(T0 - HOUR);
    expect(readGitStarts(path, 0, T0 + HOUR)).toHaveLength(3);
    store.pruneGitStarts(T0);
    expect(readGitStarts(path, 0, T0 + HOUR)).toHaveLength(2);
    store.close();
  });
});
