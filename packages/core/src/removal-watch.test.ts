/**
 * The watch of the worktree removals, with real git and real links: a junction on Windows, a symbolic link to a folder on
 * Linux. Each fixture has the ignore rule `node_modules/` (with the slash) and a guard folder outside the tree as the target
 * of the link. The start trace exists only on Windows, so most tests give the start to the engine from a trace of the test.
 * The last test uses the real trace. The script test:windows runs this file alone.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine.ts";
import { removalArguments, windowsWords, type ChainLink, type RemovalStart } from "./removal-command.ts";
import { examineRemoval, lookForLinks, removalText, type RemovalRecord } from "./removal-watch.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { StartTrace, StartTraceOptions } from "./trace.ts";
import { nodeRunner, pathKey } from "./worktrees.ts";

const hasGit = ((): boolean => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("the command line of a removal", () => {
  it("splits the words with the rules of the C runtime", () => {
    expect(windowsWords(String.raw`"C:\Program Files\Git\cmd\git.exe" -C "C:\a b\\" say \"hi\" ""`)).toEqual([String.raw`C:\Program Files\Git\cmd\git.exe`, "-C", "C:\\a b\\", "say", '"hi"', ""]);
  });

  it.each([
    [String.raw`git worktree remove C:\wt\t`, { folders: [], path: String.raw`C:\wt\t` }],
    [String.raw`"C:\Program Files\Git\cmd\git.exe" -C C:\app worktree remove --force --force "C:\w t\t"`, { folders: [String.raw`C:\app`], path: String.raw`C:\w t\t` }],
    ["git.exe -c core.longpaths=true --no-pager worktree remove -f -- -odd", { folders: [], path: "-odd" }],
  ])("reads the folders of %s", (command, expected) => {
    expect(removalArguments(command)).toEqual(expected);
  });

  it.each(["git worktree list", "git worktree remove", "git commit -m 'worktree remove x'", "node x.js worktree remove t", "headroom worktree remove t", "git log worktree remove"])("gives nothing for %s", (command) => {
    expect(removalArguments(command)).toBeNull();
  });
});

describe.skipIf(!hasGit)("the watch of the worktree removals", () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "headroom-removal-")));
  const empty = join(base, "empty.gitconfig");
  writeFileSync(empty, "");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  const stops: (() => void)[] = [];
  afterEach(() => {
    for (const stop of stops.splice(0).reverse()) stop();
  });
  afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  /** This function makes a repository with the rule `node_modules/`, a linked tree and a guard folder outside the tree. */
  const fixture = (name: string): { app: string; tree: string; guard: string; link: string } => {
    const app = join(base, name, "app");
    mkdirSync(app, { recursive: true });
    git(app, "init", "-q", "-b", "main");
    writeFileSync(join(app, ".gitignore"), "node_modules/\n");
    git(app, "add", ".");
    git(app, "commit", "-q", "-m", "first");
    const tree = join(base, name, "app-wt", "t");
    git(app, "worktree", "add", "-q", "-b", "t", tree);
    const guard = join(base, name, "guard");
    mkdirSync(guard, { recursive: true });
    writeFileSync(join(guard, "index.js"), "guard\n");
    return { app, tree, guard, link: join(tree, "node_modules") };
  };

  const CHAIN: readonly ChainLink[] = [
    { pid: 300, name: "node.exe", command: "node scripts/sweep.mjs --token=abc123def456" },
    { pid: 200, name: "bash.exe", command: "bash -c sweep" },
  ];
  const start = (at: number, tree: string, folder: string | null, more: Partial<RemovalStart> = {}): RemovalStart => ({ at, pid: 400, command: `git worktree remove "${tree}"`, folder, chain: CHAIN, ...more });

  /** This function makes an engine whose trace gives the starts of the test. */
  const watched = (): { engine: Engine; send: (start: RemovalStart) => void; seen: RemovalRecord[]; now: number } => {
    const now = 1_800_000_000_000;
    let options: StartTraceOptions | undefined;
    const trace: StartTrace = { cover: () => 1, drain: () => [], cpuMs: () => 0, jobs: () => 0, failure: () => null, ready: () => true, close: () => undefined };
    const sampler: Sampler = {
      memory: () => ({ totalMb: 32_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      startTrace: (given) => {
        options = given;
        return trace;
      },
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere", removalRunner: nodeRunner({ env }) });
    stops.push(() => engine.close());
    const seen: RemovalRecord[] = [];
    engine.onWorktreeRemoval((record) => seen.push(record));
    engine.tick();
    // The look has a limit of 250 ms on the clock of the system. A stall of the computer must not end it, so the clock stands still.
    const send = (each: RemovalStart): void => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      try {
        options?.onRemoval?.(each);
      } finally {
        clock.mockRestore();
      }
    };
    return { engine, send, seen, now };
  };
  const notices = (engine: Engine) => engine.status().alerts.filter((alert) => alert.kind === "worktree");

  it("names the tree, the link, its target and the parents of git at once, when the tree holds a link to a guard folder", () => {
    const { app, tree, guard, link } = fixture("outside");
    symlinkSync(guard, link, "junction");
    const { engine, send, seen, now } = watched();
    send(start(now, tree, app));
    // No tick ran after the start, so the notice does not wait for the next read.
    const [alert, ...rest] = notices(engine);
    expect(rest).toEqual([]);
    expect(alert).toMatchObject({ kind: "worktree", severity: "critical", subject: tree, pid: 400 });
    for (const text of [tree, link, guard, "node scripts/sweep.mjs", "(pid 300), from bash -c sweep (pid 200)"]) expect(alert?.message).toContain(text);
    // The command line of a parent can hold a secret.
    expect(JSON.stringify([alert, seen])).not.toContain("abc123def456");
    expect(seen).toMatchObject([{ tree, outcome: "outside", links: 1, outside: 1, complete: true }]);
    expect(engine.worktreeRemovals()).toEqual(seen);
    // The watch changes nothing: the link and the guard file stay.
    expect(existsSync(join(link, "index.js"))).toBe(true);
  });

  it("gives a record and no notice for a tree with no link, and no notice for a tree that is gone", () => {
    const { app, tree, link } = fixture("clean");
    mkdirSync(join(link, "a"), { recursive: true });
    const { engine, send, seen, now } = watched();
    send(start(now, tree, app));
    send(start(now, join(base, "clean", "gone"), app, { pid: 404 }));
    expect(notices(engine)).toEqual([]);
    expect(seen.map((record) => record.outcome)).toEqual(["none", "unknown"]);
  });

  it("gives a warning for a link whose target is in the tree", () => {
    const { app, tree, link } = fixture("inside");
    mkdirSync(join(link, ".pnpm", "a"), { recursive: true });
    symlinkSync(join(link, ".pnpm", "a"), join(link, "a"), "junction");
    const { engine, send, now } = watched();
    send(start(now, tree, app));
    expect(notices(engine)).toMatchObject([{ severity: "warning" }]);
  });

  it("gives one notice for the git of the folder cmd and its child, and a second one for a different tree with the same process ID", () => {
    const one = fixture("repeat");
    const two = fixture("repeat-two");
    for (const each of [one, two]) symlinkSync(each.guard, each.link, "junction");
    const { engine, send, now } = watched();
    send(start(now, one.tree, one.app));
    send(start(now + 5, one.tree, one.app));
    send(start(now + 20, one.tree, one.app, { pid: 401, chain: [{ pid: 400, name: "git.exe", command: `git worktree remove "${one.tree}"` }, ...CHAIN] }));
    expect(notices(engine)).toHaveLength(1);
    send(start(now + 40, two.tree, two.app));
    expect(notices(engine)).toHaveLength(2);
  });

  it("finds the tree of a path relative to -C, and of the last part of its path", () => {
    const { app, tree, guard, link } = fixture("relative");
    symlinkSync(guard, link, "junction");
    const runner = nodeRunner({ env });
    const trees = [
      examineRemoval(start(0, "", join(base, "relative"), { command: "git -C app worktree remove ../app-wt/t" }), { runner, clock: () => 0 }),
      examineRemoval(start(0, "", app, { command: "git worktree remove t" }), { runner, clock: () => 0 }),
    ];
    expect(trees.map((record) => [pathKey(record.tree ?? ""), record.outcome])).toEqual([
      [pathKey(tree), "outside"],
      [pathKey(tree), "outside"],
    ]);
    expect(examineRemoval(start(0, "", null, { command: "git worktree remove t" }), { runner, clock: () => 0 })).toMatchObject({ tree: null, outcome: "unknown" });
  });

  it("stops the look at its budget, and gives the count as a lower bound", () => {
    const { tree, guard, link } = fixture("budget");
    symlinkSync(guard, link, "junction");
    for (const name of ["x", "y", "z"]) symlinkSync(guard, join(tree, `z-${name}`), "junction");
    let time = 0;
    const look = lookForLinks(tree, nodeRunner({ env }), 3, () => time++);
    expect(look.complete).toBe(false);
    expect(look.links).toBeLessThan(4);
  });

  // The whole path on Windows: the jobs, the port, the reader, the working folder of git and the look.
  it.skipIf(process.platform !== "win32")("sees a real git worktree remove of a child process, with a relative path", async () => {
    const { tree, guard, link, app } = fixture("real");
    symlinkSync(guard, link, "junction");
    // A changed file makes git refuse, so the tree stays for the look.
    writeFileSync(join(tree, "new.txt"), "new\n");
    const { windowsStartTrace } = await import("./trace-windows.ts");
    const records: RemovalRecord[] = [];
    const runner = nodeRunner({ env });
    const trace = windowsStartTrace({ onRemoval: (each) => records.push(examineRemoval(each, { runner })) });
    stops.push(() => trace.close());
    for (let tries = 0; tries < 100 && trace.ready?.() !== true; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    const script = `process.stdin.once("data", () => {
      require("node:child_process").spawnSync("git", ["worktree", "remove", "../app-wt/t"], { stdio: "ignore" });
      process.stdout.write("done");
    });`;
    const child = spawn(process.execPath, ["-e", script, "removal-marker"], { cwd: app, env, stdio: ["pipe", "pipe", "inherit"] });
    stops.push(() => void child.kill());
    await new Promise((resolve) => child.once("spawn", resolve));
    expect(trace.cover(child.pid ?? 0)).not.toBeNull();
    child.stdin.write("go\n");
    await new Promise((resolve) => child.stdout.once("data", resolve));
    for (let tries = 0; tries < 100 && records.length === 0; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
    const record = records[0];
    expect(record).toMatchObject({ outcome: "outside", links: 1 });
    expect(pathKey(record?.tree ?? "")).toBe(pathKey(tree));
    // The text of the notice cuts a long command line, so the record gives the whole one.
    expect(record?.chain.find((each) => each.pid === child.pid)?.command).toContain("removal-marker");
    expect(removalText(record as RemovalRecord)).toContain(`(pid ${child.pid})`);
  }, 30_000);
});
