import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { nodeRunner, pathKey, removeWorktree, scanWorktrees, sharedReads, type WorktreeRunner, type WorktreeScan } from "./worktrees.ts";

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
    for (const [index, text] of ["one\n", "two\n"].entries()) {
      writeFileSync(join(tree("ahead"), "a.txt"), text);
      // A file that is as new as the index is not sure ("racy git"), and a fast commit is in the same tick of the clock.
      const before = new Date(Date.now() - (index + 1) * 60_000);
      utimesSync(join(tree("ahead"), "a.txt"), before, before);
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

  it("asks git status one time for an idle tree with changes, and again after a new index, a new commit, a new top entry or 7 days", async () => {
    const { root, app, tree } = makeRepo("again");
    for (const branch of ["changed", "untracked", "touched"]) addTree(app, tree(branch), branch);
    writeFileSync(join(tree("changed"), "src", "deep", "b.ts"), "export const b = 1;\n");
    writeFileSync(join(tree("untracked"), "new.txt"), "");
    // A file with a new time and the same content: git status gives no change, and that answer does not stay.
    utimesSync(join(tree("touched"), "a.txt"), new Date(), new Date());
    const changes = join(base, "again", "changes.json");
    /** This function scans one time, and gives the trees that git status read. */
    const asked = async (now: number): Promise<string[]> => {
      const { runner, calls } = counting(nodeRunner({ env }));
      const scan = await scanWorktrees({ roots: [root], runner, now, changes });
      expect(Object.fromEntries(scan.trees.map((each) => [pathKey(each.path).split("/").pop(), each.dirty]))).toMatchObject({ changed: true, untracked: true });
      return calls.map((args) => relative(join(root, "app-wt"), args[args.indexOf("-C") + 1] ?? "")).sort();
    };
    expect(await asked(later)).toEqual(["changed", "touched", "untracked"]);
    expect(await asked(later + 60_000)).toEqual(["touched"]);
    // A new top entry.
    writeFileSync(join(tree("untracked"), "newer.txt"), "");
    expect(await asked(later + 120_000)).toEqual(["touched", "untracked"]);
    // A new index with the same files.
    git(tree("changed"), "reset", "-q");
    expect(await asked(later + 180_000)).toEqual(["changed", "touched"]);
    // A new commit on the branch of the tree.
    git(tree("changed"), "commit", "-q", "--allow-empty", "-m", "empty");
    expect(await asked(later + 240_000)).toEqual(["changed", "touched"]);
    expect(await asked(later + 300_000)).toEqual(["touched"]);
    expect(await asked(later + 8 * 86_400_000)).toEqual(["changed", "touched", "untracked"]);
    // A file that is not valid costs only the saved answers.
    writeFileSync(changes, "{");
    expect(await asked(later + 300_000)).toEqual(["changed", "touched", "untracked"]);
  });

  it("removes clean trees with one git command for each: the removal itself", async () => {
    const { root, app, tree } = makeRepo("remove");
    for (const branch of ["one", "two", "alone"]) addTree(app, tree(branch), branch);
    const { runner, calls } = counting(nodeRunner({ env }));
    const safety = { runner, roots: [root], mains: [app], main: app };
    const reads = sharedReads(runner);
    for (const branch of ["one", "two"]) expect(await removeWorktree(tree(branch), { ...safety, reads })).toMatchObject({ ok: true, refused: null });
    // One tree with no shared reads also reads the files.
    expect(await removeWorktree(tree("alone"), safety)).toMatchObject({ ok: true, refused: null });
    expect(calls.map((args) => args.slice(2, 4).join(" "))).toEqual(["worktree remove", "worktree remove", "worktree remove"]);
  });

  it("refuses a tree that got a change or a commit after the shared reads, as git does", async () => {
    const { root, app, tree } = makeRepo("late");
    for (const branch of ["first", "edited", "added", "committed"]) addTree(app, tree(branch), branch);
    const runner = nodeRunner({ env });
    const options = { runner, roots: [root], mains: [app], main: app, backup: false, reads: sharedReads(runner) };
    expect(await removeWorktree(tree("first"), options)).toMatchObject({ ok: true });
    writeFileSync(join(tree("edited"), "src", "deep", "b.ts"), "export const late = 1;\n");
    writeFileSync(join(tree("added"), "new.txt"), "");
    git(tree("committed"), "commit", "-q", "--allow-empty", "-m", "late");
    expect((await removeWorktree(tree("edited"), options)).refused).toMatch(/has changes that are not committed/);
    expect((await removeWorktree(tree("added"), options)).refused).toMatch(/has changes that are not committed/);
    expect((await removeWorktree(tree("committed"), options)).refused).toMatch(/has 1 commit that is not on a remote/);
  });
});
