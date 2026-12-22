import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeRunner, Store } from "@headroom/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { databasePath } from "./paths.ts";
import { worktreeCommand } from "./worktree-cli.ts";
import { registeredRepositories, repositoryRoots } from "./worktree-roots.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-roots-")));
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });

beforeAll(() => {
  const empty = join(base, "empty.gitconfig");
  writeFileSync(empty, "");
  const env = { HEADROOM_HOME: join(base, "headroom"), HOME: join(base, "home"), USERPROFILE: join(base, "home"), GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  mkdirSync(join(base, "headroom"));
  mkdirSync(join(base, "home", "git"), { recursive: true });
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

/** This function makes a repository with its remote, and one worktree with an uncommitted file. */
function repository(folder: string, name: string): { main: string; tree: string; remote: string } {
  mkdirSync(folder, { recursive: true });
  const remote = join(base, `${name}.git`);
  git(base, "init", "-q", "--bare", "-b", "main", remote);
  const main = join(folder, name);
  git(base, "clone", "-q", remote, main);
  writeFileSync(join(main, "a.txt"), "a\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "first");
  git(main, "push", "-q", "origin", "HEAD:main");
  const tree = join(folder, `${name}-wt`, "t");
  git(main, "worktree", "add", "-q", "-b", `${name}-t`, tree);
  writeFileSync(join(tree, "work.txt"), "work\n");
  return { main, tree, remote };
}

const remove = async (tree: string, more: string[] = []): Promise<{ code: number; text: string }> => {
  const lines: string[] = [];
  const output = { out: (text: string) => void lines.push(text), err: (text: string) => void lines.push(text) };
  const code = await worktreeCommand(["remove", tree, ...more], { output, runner: nodeRunner(), cwd: base, memory: async () => () => null, commandLines: async () => [], connect: () => null, outerLease: undefined, treeProcesses: async () => [] });
  return { code, text: lines.join("\n") };
};

describe("the roots of headroom worktree remove", () => {
  it("removes a tree of a registered repository outside the default root, with the check of the links and the backup", async () => {
    const shop = repository(join(base, "drive"), "shop");
    const other = repository(join(base, "drive"), "other");
    // With no registry, the default root is the only root.
    expect(registeredRepositories()).toEqual([]);
    expect((await remove(shop.tree)).text).toContain("is outside the roots");
    // The registry names the repository `shop`, and not `other`.
    const registry = join(base, "registry", "roles.json");
    mkdirSync(join(base, "registry", "roles"), { recursive: true });
    writeFileSync(registry, JSON.stringify({ roles: [{ id: "shop", repos: [shop.main, join(base, "drive", "none")] }] }));
    const store = new Store(databasePath());
    store.setConfig("rolesFile", registry);
    store.close();
    expect(registeredRepositories()).toEqual([shop.main, join(base, "drive", "none")]);

    const outside = await remove(other.tree);
    expect(outside.code).toBe(1);
    expect(outside.text).toContain("is outside the roots");
    expect(existsSync(other.tree)).toBe(true);
    // A main checkout in a root stays.
    expect((await remove(shop.main)).code).toBe(1);
    // A --root replaces the registered roots.
    expect((await remove(shop.tree, ["--root", join(base, "home", "git")])).text).toContain("is outside the roots");

    // The check of the links refuses a tree that a link of the main checkout names.
    symlinkSync(shop.tree, join(shop.main, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    const linked = await remove(shop.tree);
    expect(linked).toMatchObject({ code: 1 });
    expect(linked.text).toContain("refused");
    expect(existsSync(shop.tree)).toBe(true);
    rmSync(join(shop.main, "node_modules"));

    const removed = await remove(shop.tree);
    expect(removed.text).toContain("refs/backup/wt-removal/");
    expect(removed.code).toBe(0);
    expect(existsSync(shop.tree)).toBe(false);
    expect(git(shop.remote, "for-each-ref", "--format=%(refname)", "refs/backup")).toContain("refs/backup/wt-removal/");
  }, 60_000);

  it("gives the main checkout and its worktree folder, and skips a folder with no .git folder", () => {
    const home = join(base, "home2");
    mkdirSync(join(home, "app", ".git"), { recursive: true });
    mkdirSync(join(home, "app-wt"));
    mkdirSync(join(home, "solo", ".git"), { recursive: true });
    mkdirSync(join(home, "plain-wt"), { recursive: true });
    mkdirSync(join(home, "plain"));
    expect(repositoryRoots(["~/app/", "~/solo", "~/plain", "~/absent"], home)).toEqual({ mains: [join(home, "app"), join(home, "solo")], roots: [join(home, "app"), join(home, "app-wt"), join(home, "solo")] });
  });
});
