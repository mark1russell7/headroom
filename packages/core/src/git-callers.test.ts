import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commandLabel, hasCommandLabel, MISSING_FETCH } from "./git-callers.ts";
import { Engine } from "./engine.ts";
import { ProcTree, type ProcFacts } from "./linux-proc-events.ts";
import { readGitStarts, Store } from "./store.ts";
import { TraceBook, type StartTrace, type TraceContext, type TraceEvent, type TraceRoot } from "./trace.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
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
    // Node renames its main thread, and Linux then gives that name for the process.
    expect(hasCommandLabel("node-MainThread")).toBe(true);
    expect(commandLabel("node-MainThread", argv)).toBe(label);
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

  it("counts a shell that becomes git with no fork one time, for the program that started the shell", () => {
    const { run, change, book } = computer();
    run(20, 10, ["node", "scripts/check.ts"]);
    run(21, 20, ["sh", "-c", "git grep x HEAD"]);
    change(21, ["git", "grep", "x", "HEAD"]);
    run(30, 21, ["git", "-c", "fetch.negotiationAlgorithm=noop", "fetch", "origin", "--stdin"]);
    // Git starts its own shell, and the shell becomes git. The process stays under the outermost git command.
    run(31, 30, ["sh", "-c", "git index-pack --stdin"]);
    change(31, ["git", "index-pack", "--stdin"]);
    change(31, ["git", "index-pack", "--stdin", "--fix-thin"]);
    const own = { hour: T0, owner: "session:shop" };
    expect(book.takeGitStarts()).toEqual([
      { ...own, caller: "node check.ts", nested: false, command: "git grep", starts: 1 },
      { ...own, caller: "git grep", nested: true, command: MISSING_FETCH, starts: 1 },
      { ...own, caller: "git grep", nested: true, command: "git index-pack", starts: 1 },
    ]);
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
    store.addGitStarts([], null);
    store.addGitStarts([row, { ...row, hour: T0 - HOUR, starts: 50 }], { from: T0 - 5 * MIN, to: T0 + 2 * MIN });
    store.addGitStarts([row, fetches], { from: T0 + 2 * MIN, to: T0 + 12 * MIN });
    const counts = { minutes: 12, rows: [fetches, { ...row, starts: 8 }] };
    expect(readGitStarts(path, T0, T0 + HOUR)).toEqual(counts);
    // The counts are in whole hours, so a window that starts in the hour has all of it.
    expect(readGitStarts(path, T0 + 48 * MIN, T0 + HOUR)).toEqual(counts);
    store.pruneGitStarts(T0 - HOUR);
    expect(readGitStarts(path, 0, T0 + HOUR)).toMatchObject({ minutes: 17, rows: { length: 3 } });
    store.pruneGitStarts(T0);
    expect(readGitStarts(path, 0, T0 + HOUR)).toMatchObject({ minutes: 12, rows: { length: 2 } });
    store.close();
  });

  it("gets the counts and their time from the trace of the daemon", () => {
    const path = storePath();
    let now = T0;
    let keys = 0;
    let events: TraceEvent[] = [];
    const trace: StartTrace = {
      commands: true,
      cover: () => ++keys,
      drain: () => events.splice(0),
      cpuMs: () => 0,
      jobs: () => keys,
      failure: () => null,
      close: () => undefined,
    };
    const engine = new Engine({
      sampler: {
        memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 10_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
        processes: () => [{ pid: 77, ppid: 1, name: "bash", workingMb: 10, privateMb: 10, startedAt: T0 - MIN }],
        startTrace: () => trace,
        close: () => undefined,
      },
      store: new Store(path),
      now: () => now,
      sessionsDir: "/nowhere",
    });
    engine.setConfig({ startTrace: ["other"] });
    engine.tick();
    expect(keys).toBe(1);
    events = [{ type: "start", key: 1, pid: 90, ppid: 77, name: "git", at: now, command: "git log" }];
    for (let seconds = 0; seconds < 5 * 60; seconds += 10) {
      now += 10_000;
      engine.tick();
    }
    engine.close();
    const counts = readGitStarts(path, T0, T0 + HOUR);
    expect(counts?.rows).toMatchObject([{ hour: T0, caller: "bash", nested: false, command: "git log", starts: 1 }]);
    expect(counts?.minutes).toBeGreaterThanOrEqual(4);
    expect(counts?.minutes).toBeLessThanOrEqual(5);
  });
});
