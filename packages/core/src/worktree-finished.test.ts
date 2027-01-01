import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Store } from "./store.ts";
import type { Lease } from "./broker.ts";
import { finishedBranches, finishedTrees, holderOf, ownedTrees, type FolderHolder } from "./worktree-finished.ts";
import { nodeRunner, pathKey, scanWorktrees, type GitResult, type Worktree } from "./worktrees.ts";

// A real remote, a real clone and real worktrees: one branch with a merge commit, one with a squash merge whose branch the
// host deleted, one open branch, one local branch and one detached tree.

const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-finished-")));
const remote = join(base, "remote.git");
const main = join(base, "app");
const tree = (name: string): string => join(base, `app-${name}`);
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" };
const git = (folder: string, ...args: string[]): string => execFileSync("git", ["-C", folder, ...args], { env, encoding: "utf8" });
/** This function commits one new file in a folder. */
const commit = (folder: string, name: string): void => {
  writeFileSync(join(folder, `${name}.txt`), name);
  git(folder, "add", ".");
  git(folder, "commit", "-qm", name);
};

beforeAll(() => {
  mkdirSync(remote);
  git(remote, "init", "-q", "--bare", "-b", "main");
  git(base, "clone", "-q", remote, main);
  git(main, "checkout", "-qB", "main");
  commit(main, "first");
  git(main, "push", "-q", "-u", "origin", "main");
  for (const name of ["merged", "squashed", "open", "local"]) {
    git(main, "worktree", "add", "-q", "-b", name, tree(name));
    commit(tree(name), name);
    if (name !== "local") git(tree(name), "push", "-q", "-u", "origin", name);
  }
  git(main, "worktree", "add", "-q", "--detach", tree("detached"));
  git(main, "merge", "-q", "--no-ff", "-m", "merge", "merged");
  git(main, "merge", "-q", "--squash", "squashed");
  git(main, "commit", "-qm", "squash");
  git(main, "push", "-q", "origin", "main", ":squashed");
  git(main, "fetch", "-q", "--prune");
}, 60_000);
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

describe("the finished branches of a checkout", () => {
  it("tells a merged branch, a squashed branch whose remote is gone, an open branch and a local branch apart", async () => {
    const found = await finishedBranches(main, nodeRunner());
    if (typeof found === "string") throw new Error(found);
    expect(found.base).toBe("refs/remotes/origin/main");
    expect([...found.ends].sort()).toEqual([["main", "merged"], ["merged", "merged"], ["squashed", "gone"]]);
    expect([...found.unknown]).toEqual(["local"]);
  });

  it("starts two git commands for a checkout, however many branches it has, and gives the error of git", async () => {
    const calls: string[] = [];
    const answer = (stdout: string, code = 0): GitResult => ({ code, stdout, stderr: code === 0 ? "" : "fatal: no" });
    const many = Array.from({ length: 300 }, (_, index) => `refs/heads/b${index}\trefs/remotes/origin/b${index}\t`).join("\n");
    const runner = { git: async (args: readonly string[]) => (calls.push(args.join(" ")), answer(args.some((arg) => arg.startsWith("--merged=")) ? "refs/heads/b1\n" : `${many}\nrefs/remotes/origin/HEAD\t\trefs/remotes/origin/trunk\nrefs/remotes/origin/trunk\t\t\nrefs/remotes/origin/b2\t\t\n`)) };
    const found = await finishedBranches("/r/app", runner);
    if (typeof found === "string") throw new Error(found);
    expect(calls).toHaveLength(2);
    expect(found.base).toBe("refs/remotes/origin/trunk");
    expect([found.ends.get("b1"), found.ends.get("b2"), found.ends.get("b3")]).toEqual(["merged", undefined, "gone"]);
    expect(await finishedBranches("/r/app", { git: async () => answer("", 128) })).toBe("/r/app: fatal: no");
  });
});

describe("the finished trees by owner", () => {
  const holders: FolderHolder[] = [
    { folder: join(tree("merged"), "packages", "a"), holder: "session:one", at: 5 },
    { folder: tree("merged"), holder: "session:old", at: 2 },
    { folder: `${tree("squashed")}-other`, holder: "session:wrong", at: 9 },
    { folder: main, holder: "session:main", at: 9 },
  ];

  it("gives each finished tree to the holder of its newest job, and only counts a branch with no known end", async () => {
    const scan = await scanWorktrees({ roots: [base], runner: nodeRunner() });
    const report = await finishedTrees(scan, holders, nodeRunner());
    expect(report.owners.map((owner) => [owner.holder, owner.trees.map((each) => [pathKey(each.path), each.branch, each.end, each.state])])).toEqual([
      ["session:one", [[pathKey(tree("merged")), "merged", "merged", "active"]]],
      [null, [[pathKey(tree("squashed")), "squashed", "gone", "active"]]],
    ]);
    expect(report).toMatchObject({ unknown: 1, errors: [] });
  });

  it("names the newest job inside a tree, and no job of a folder with the same start of its name", () => {
    expect(holderOf(tree("merged"), holders)).toBe("session:one");
    expect(holderOf(tree("squashed"), holders)).toBeNull();
  });

  it("reads the holder of the newest lease of each folder from the store", () => {
    const store = new Store(":memory:");
    const lease = (id: string, holder: string, requestedAt: number, folder?: string): Lease =>
      ({ id, holder, job: "test", amounts: { memory: 1 }, priority: 0, pid: null, ttlMs: 1000, state: "released", requestedAt, grantedAt: null, endedAt: requestedAt + 1, heartbeatAt: requestedAt, reason: null, ...(folder === undefined ? {} : { folder }) }) as unknown as Lease;
    for (const each of [lease("a", "one", 10, "/r/a"), lease("b", "two", 30, "/r/a"), lease("c", "three", 20, "/r/a"), lease("d", "four", 5, "/r/b"), lease("e", "five", 6)]) store.saveLease(each);
    expect(store.folderHolders()).toEqual([{ folder: "/r/a", holder: "two", at: 30 }, { folder: "/r/b", holder: "four", at: 5 }]);
    store.close();
  });
});

describe("the owner and the size of each worktree (H72)", () => {
  const tree = (path: string): Worktree => ({ path, main: "/srv/app", repo: "app", branch: "b", state: "active", reasons: [], dirty: null, unpushed: null, changedAt: 1, locked: false, inRoots: true, nodeModulesBytes: null });
  const sizes: Readonly<Record<string, number>> = { "/srv/a": 5, "/srv/b": 90, "/srv/c": 40, "/srv/d": 999 };

  it("gives the owner with the most bytes first, the unknown owner last, and waits at the gate before each walk", async () => {
    const steps: string[] = [];
    const measure = (path: string) => (steps.push(path), Promise.resolve({ bytes: sizes[path] ?? 0, newestMs: 0, partial: path === "/srv/c" }));
    const holders: FolderHolder[] = [{ folder: "/srv/a", holder: "one", at: 1 }, { folder: "/srv/c/packages", holder: "one", at: 1 }, { folder: "/srv/b", holder: "two", at: 1 }];
    const gate = () => (steps.push("gate"), Promise.resolve());
    const owners = await ownedTrees({ trees: Object.keys(sizes).map(tree) }, holders, { measure }, { gate, platform: "linux" });
    expect(owners.map((owner) => [owner.holder, owner.bytes, owner.trees.map((each) => [each.path, each.partial])])).toEqual([
      ["two", 90, [["/srv/b", false]]],
      ["one", 45, [["/srv/c", true], ["/srv/a", false]]],
      [null, 999, [["/srv/d", false]]],
    ]);
    expect(steps).toEqual(["gate", "/srv/a", "gate", "/srv/b", "gate", "/srv/c", "gate", "/srv/d"]);
  });

  it("gives the trees with no job to their own repository", async () => {
    const other = { ...tree("/srv/e"), repo: "lib", main: "/srv/lib" };
    const owners = await ownedTrees({ trees: [tree("/srv/a"), other, tree("/srv/b")] }, [], {});
    expect(owners.map((owner) => [owner.holder, owner.repo, owner.trees.map((each) => each.path)])).toEqual([
      [null, "app", ["/srv/a", "/srv/b"]],
      [null, "lib", ["/srv/e"]],
    ]);
  });

  it("gives no size with no measure", async () => {
    expect(await ownedTrees({ trees: [tree("/srv/a")] }, [], {})).toMatchObject([{ holder: null, bytes: 0, trees: [{ bytes: null }] }]);
  });
});
