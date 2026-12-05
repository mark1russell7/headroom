/**
 * The links of a tree at its removal (H260), with real git and real links: a junction on Windows, a symbolic link to a
 * folder on Linux. git for Windows reads a junction as a link, so the ignore rule `node_modules/` (with the slash) does not
 * match it, the delete of node_modules skips it, and `git worktree remove` deleted the files of its target (12-05). Each
 * test has a guard folder outside the tree as the target of the link, and each guard file must stay. The script
 * test:windows runs this file on Windows, where the junctions are real.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanWorktrees, nodeRunner, pathKey, removeWorktree, scanWorktrees, type WorktreeRunner } from "./worktrees.ts";

/** The real git tests need git. They use no global or system git settings. */
const hasGit = ((): boolean => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** A junction on Windows needs no rights. On Linux the type is ignored, and the link is a symbolic link. */
const LINK_TYPE = "junction";

describe.skipIf(!hasGit)("the links of a tree at its removal (H260)", () => {
  // The native form gives the long name of each folder: the temp folder of a Windows runner has the 8.3 name RUNNER~1,
  // and git lists the long name.
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "headroom-links-")));
  const empty = join(base, "empty.gitconfig");
  writeFileSync(empty, "");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  /** This function makes a repository `app` with the ignore rule `rule`, pushed to a bare origin, and a linked tree `t`. */
  const repo = (name: string, rule: string): { root: string; app: string; tree: string; record: string } => {
    const root = join(base, name, "git");
    mkdirSync(root, { recursive: true });
    git(base, "init", "-q", "--bare", "-b", "main", join(name, "origin.git"));
    git(base, "clone", "-q", join(base, name, "origin.git"), join(root, "app"));
    const app = join(root, "app");
    writeFileSync(join(app, ".gitignore"), `${rule}\n`);
    mkdirSync(join(app, "src"), { recursive: true });
    writeFileSync(join(app, "src", "a.ts"), "export {};\n");
    git(app, "add", ".");
    git(app, "commit", "-q", "-m", "first");
    git(app, "push", "-q", "origin", "HEAD:main");
    const tree = join(root, "app-wt", "t");
    git(app, "worktree", "add", "-q", "-b", "t", tree);
    return { root, app, tree, record: join(base, name, "removals.json") };
  };

  /** This function makes a guard folder with files at two depths, and gives its files. */
  const guard = (path: string): string[] => {
    const files = [join(path, "index.js"), join(path, "deep", "b.js")];
    mkdirSync(join(path, "deep"), { recursive: true });
    for (const file of files) writeFileSync(file, "guard\n");
    return files;
  };

  const kept = (files: readonly string[]): string[] => files.filter((file) => !existsSync(file));

  for (const rule of ["node_modules/", "node_modules"]) {
    it(`keeps each file of the target of a node_modules link at headroom worktree remove, with the rule ${rule}`, async () => {
      const name = rule.endsWith("/") ? "remove-slash" : "remove-plain";
      const { root, app, tree, record } = repo(name, rule);
      const files = guard(join(base, name, "guard"));
      symlinkSync(join(base, name, "guard"), join(tree, "node_modules"), LINK_TYPE);
      const runner = nodeRunner({ env });
      const result = await removeWorktree(tree, { roots: [root], mains: [app], runner, main: app, record });
      expect(kept(files)).toEqual([]);
      expect(result.refused).toBeNull();
      expect(result.ok).toBe(true);
      expect((result.unlinked ?? []).map((link) => pathKey(link))).toEqual([pathKey(join(tree, "node_modules"))]);
      expect(existsSync(tree)).toBe(false);
    });
  }

  it("keeps each file of the node_modules of the main checkout when the tree's node_modules is a link to it (the reverse direction)", async () => {
    const { root, app, tree, record } = repo("reverse", "node_modules/");
    const files = guard(join(app, "node_modules"));
    symlinkSync(join(app, "node_modules"), join(tree, "node_modules"), LINK_TYPE);
    symlinkSync(join(app, "node_modules"), join(tree, "src", "node_modules"), LINK_TYPE);
    const runner = nodeRunner({ env });
    const result = await removeWorktree(tree, { roots: [root], mains: [app], runner, main: app, record });
    expect(kept(files)).toEqual([]);
    expect(readdirSync(join(app, "node_modules")).sort()).toEqual(["deep", "index.js"]);
    expect(result.ok).toBe(true);
    expect(result.unlinked?.length).toBe(2);
  });

  it("keeps each file of the target of a node_modules link at headroom worktree clean", async () => {
    const { root, app, tree } = repo("clean", "node_modules/");
    const files = guard(join(base, "clean", "guard"));
    const link = join(tree, "node_modules");
    symlinkSync(join(base, "clean", "guard"), link, LINK_TYPE);
    // The tree is idle: each entry is 10 days old, the link and its target too.
    const old = new Date(Date.now() - 10 * 86_400_000);
    const target = join(base, "clean", "guard");
    for (const each of [...files, join(target, "deep"), target, join(tree, "src", "a.ts"), join(tree, "src"), join(tree, ".gitignore"), join(tree, ".git")]) utimesSync(each, old, old);
    lutimesSync(link, old, old);
    const runner = nodeRunner({ env });
    const scan = await scanWorktrees({ roots: [root], runner, now: Date.now() + 2 * 86_400_000 });
    expect(scan.trees.map((each) => pathKey(each.path))).toContain(pathKey(tree));
    const result = await cleanWorktrees(scan, { runner, dryRun: false, minFreeMb: 0, pauseMs: 0, sleep: async () => {} });
    expect(kept(files)).toEqual([]);
    const action = result.actions.find((each) => pathKey(each.path) === pathKey(tree));
    expect(action).toMatchObject({ action: "remove", ok: true });
    expect((action?.unlinked ?? []).map((each) => pathKey(each))).toEqual([pathKey(link)]);
    expect(existsSync(tree)).toBe(false);
  });

  it("stops before git while a link of the tree cannot be unlinked, and keeps the tree and the target", async () => {
    const { root, app, tree, record } = repo("stuck", "node_modules/");
    const files = guard(join(base, "stuck", "guard"));
    symlinkSync(join(base, "stuck", "guard"), join(tree, "node_modules"), LINK_TYPE);
    const real = nodeRunner({ env });
    const calls: string[] = [];
    const runner: WorktreeRunner = {
      ...real,
      git: (args, options) => {
        if (args.includes("worktree") && args.includes("remove")) calls.push("remove");
        return real.git(args, options);
      },
      unlink: (path) => {
        throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${path}'`), { code: "EPERM" });
      },
    };
    const result = await removeWorktree(tree, { roots: [root], mains: [app], runner, main: app, record });
    expect(result).toMatchObject({ ok: false, refused: null });
    expect(result.steps.at(-1)).toMatch(/A link is still in the tree/);
    expect(calls).toEqual([]);
    expect(kept(files)).toEqual([]);
    expect(existsSync(join(tree, "src", "a.ts"))).toBe(true);
    expect(git(app, "worktree", "list", "--porcelain")).toMatch(/app-wt/);
  });
});
