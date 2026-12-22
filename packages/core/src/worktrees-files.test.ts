import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { nodeRunner, pathKey, scanWorktrees, type WorktreeRunner, type WorktreeScan } from "./worktrees.ts";

// The reader of the git files has its home in @procedures/git (entry /repo-files), with its own tests. These tests hold
// the gain of the scan: a walk with byte reads starts no git process for a sure fact, and it gives the facts of git.


/** The real git tests need git. They use no global or system git settings. */
const hasGit = ((): boolean => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasGit)("the scan reads the git files, against git (h245)", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-gitfiles-")));
  const empty = join(base, "empty.gitconfig");
  writeFileSync(empty, "");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const later = Date.now() + 2 * 86_400_000;

  /** This function makes a repository with a remote, and gives the paths. */
  const makeRepo = (name: string): { root: string; app: string; tree: (branch: string) => string } => {
    const root = join(base, name, "git");
    mkdirSync(root, { recursive: true });
    git(base, "init", "-q", "--bare", "-b", "main", join(name, "origin.git"));
    const app = join(root, "app");
    git(base, "clone", "-q", join(base, name, "origin.git"), app);
    writeFileSync(join(app, ".gitignore"), "node_modules\n*.log\n");
    mkdirSync(join(app, "src", "deep"), { recursive: true });
    writeFileSync(join(app, "src", "deep", "b.ts"), "export {};\n");
    writeFileSync(join(app, "a.txt"), "a\n");
    git(app, "add", ".");
    git(app, "commit", "-q", "-m", "first");
    git(app, "push", "-q", "origin", "HEAD:main");
    return { root, app, tree: (branch) => join(root, "app-wt", branch) };
  };

  /** This function adds a pushed tree, and makes its files older than its index, as a tree that waited for a day. */
  const addTree = (app: string, path: string, branch: string): void => {
    git(app, "worktree", "add", "-q", "-b", branch, path);
    git(path, "push", "-q", "origin", `HEAD:${branch}`);
    const old = new Date(Date.now() - 3_600_000);
    const stack = [path];
    while (stack.length > 0) {
      const folder = stack.pop() as string;
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (entry.name === ".git") continue;
        const child = join(folder, entry.name);
        if (entry.isDirectory()) stack.push(child);
        else utimesSync(child, old, old);
      }
    }
    // A mixed reset writes the new data of the files into the index, after the files.
    git(path, "reset", "-q");
  };

  /** This function counts the git commands of a runner. */
  const counting = (inner: WorktreeRunner): { runner: WorktreeRunner; calls: string[][] } => {
    const calls: string[][] = [];
    return { runner: { ...inner, git: (args) => (calls.push([...args]), inner.git(args)) }, calls };
  };

  /** This function gives the facts of a scan that the reads must give the same as git. */
  const facts = (scan: WorktreeScan): unknown[] =>
    scan.trees
      .map((tree) => ({ path: pathKey(tree.path), state: tree.state, dirty: tree.dirty, unpushed: tree.unpushed, branch: tree.branch, locked: tree.locked, reasons: tree.reasons }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));

  /** A runner with no byte reads: each fact comes from git, as before h245. */
  const gitOnly = (): WorktreeRunner => ({ ...nodeRunner({ env }), readAt: undefined, fileStat: undefined });

  it("a walk of several clean, ignored and ahead trees, with packed and loose objects, starts no git process", async () => {
    const { root, app, tree } = makeRepo("quiet");
    for (const branch of ["one", "two", "three", "ahead"]) addTree(app, tree(branch), branch);
    mkdirSync(join(tree("one"), "node_modules", "x"), { recursive: true });
    writeFileSync(join(tree("one"), "node_modules", "x", "index.js"), "");
    writeFileSync(join(tree("two"), "debug.log"), "");
    git(tree("three"), "worktree", "lock", tree("three"));
    // Pack the objects and the refs, then make two loose commits on no remote.
    git(app, "gc", "-q");
    for (const text of ["one\n", "two\n"]) {
      writeFileSync(join(tree("ahead"), "a.txt"), text);
      git(tree("ahead"), "commit", "-q", "-am", text.trim());
    }
    // A file that is as new as its index needs git. This file is older than its index, as in a tree that waited for a day.
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(tree("ahead"), "a.txt"), old, old);
    git(tree("ahead"), "reset", "-q");
    const { runner, calls } = counting(nodeRunner({ env }));
    const scan = await scanWorktrees({ roots: [root], runner, now: later });
    expect(calls).toEqual([]);
    const byGit = await scanWorktrees({ roots: [root], runner: gitOnly(), now: later });
    expect(facts(scan)).toEqual(facts(byGit));
    const states = Object.fromEntries(scan.trees.map((each) => [pathKey(each.path).split("/").pop(), [each.state, each.unpushed]]));
    expect(states).toEqual({ one: ["removable", 0], two: ["removable", 0], three: ["keep", 0], ahead: ["keep", 2] });
  });

  it("asks git status only for a tree that the files do not make sure, and gives the facts of git", async () => {
    const { root, app, tree } = makeRepo("mixed");
    for (const branch of ["clean", "changed", "untracked", "staged", "deleted", "gone"]) addTree(app, tree(branch), branch);
    writeFileSync(join(tree("changed"), "a.txt"), "changed\n");
    writeFileSync(join(tree("untracked"), "new.txt"), "");
    writeFileSync(join(tree("staged"), "new.txt"), "");
    git(tree("staged"), "add", "new.txt");
    rmSync(join(tree("deleted"), "src", "deep", "b.ts"));
    // A tree whose folder is gone is prunable.
    rmSync(tree("gone"), { recursive: true, force: true });
    const { runner, calls } = counting(nodeRunner({ env }));
    const scan = await scanWorktrees({ roots: [root], runner, now: later });
    const asked = calls.map((args) => `${args.includes("status") ? "status" : args.join(" ")} ${relative(join(root, "app-wt"), args[args.indexOf("-C") + 1] ?? "")}`);
    expect(asked.sort()).toEqual(["status changed", "status staged", "status untracked"]);
    const byGit = await scanWorktrees({ roots: [root], runner: gitOnly(), now: later });
    expect(facts(scan)).toEqual(facts(byGit));
    const states = Object.fromEntries(scan.trees.map((each) => [pathKey(each.path).split("/").pop(), [each.state, each.dirty]]));
    expect(states).toEqual({
      clean: ["removable", false],
      changed: ["keep", true],
      untracked: ["keep", true],
      staged: ["keep", true],
      deleted: ["keep", true],
      gone: ["broken", null],
    });
    expect(statSync(app).isDirectory()).toBe(true);
  });
});
