import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  classifyWorktree,
  cleanDue,
  cleanOrphans,
  cleanWorktrees,
  DELETE_RETRY_MS,
  deleteFailureSteps,
  ENDED_REMOVALS_KEPT,
  endedRemovals,
  findBuildOutputs,
  findNodeModules,
  hookNaming,
  hooksPathOf,
  installLinkRefusal,
  jobFolders,
  keepAlert,
  LinkCache,
  linksInto,
  moduleFolders,
  moduleLinks,
  namedByProcess,
  nodeRunner,
  parsePorcelain,
  pathKey,
  trimEndSlashes,
  readRemovals,
  refusal,
  removeEmptyFolder,
  removeLinksFirst,
  removeNodeModules,
  removeWorktree,
  repoCheckouts,
  samePath,
  scanWorktrees,
  sharedReads,
  summarize,
  treeProcesses,
  treeProcessSteps,
  unpushedByHead,
  worktreeRulesSource,
  WORKTREE_CLEAN_EVERY_MS,
  type CleanOptions,
  type CleanResult,
  type EntryKind,
  type GitResult,
  type WorktreeRunner,
  type WorktreeScan,
} from "./worktrees.ts";

const NOW = Date.UTC(2026, 10, 8, 12);
const OLD = NOW - 3 * 86_400_000;
const FRESH = NOW - 3_600_000;
const ROOT = "/r/git";
const key = (path: string): string => pathKey(path, "linux");
/** The fake commit of the HEAD of a tree. */
const headOf = (path: string): string => `c${key(path).replace(/[^a-z0-9]/gi, "_")}`;

interface Node {
  kind: EntryKind;
  mtimeMs: number;
  text?: string;
  /** The target of a link. A link with no target cannot be read. */
  target?: string;
}

interface Tree {
  path: string;
  branch?: string;
  locked?: boolean;
  prunable?: boolean;
}

/** How the fake `git worktree remove` acts: it removes the tree, it fails partway after it unregisters the tree, or it refuses. */
type RemoveMode = "ok" | "partial" | "refuse";

/** A fake file system and a fake git for the tests. */
class Fake implements WorktreeRunner {
  readonly nodes = new Map<string, Node>();
  readonly trees = new Map<string, Tree[]>();
  readonly dirty = new Set<string>();
  readonly unpushed = new Map<string, number>();
  readonly gitCalls: string[][] = [];
  readonly removed: string[] = [];
  readonly order: string[] = [];
  removeMode: RemoveMode = "ok";
  /**
   * The error that the next `treeErrorTimes` calls of removeTree throw. Before each throw, a call deletes nothing, or only the
   * `.git` file with `treeDropsGit`, or the first `treeFrees` files of the tree that are left.
   */
  treeError: Error | null = null;
  treeErrorTimes = 1;
  treeDropsGit = false;
  treeFrees = 0;
  /** The waits of the delete of the rest, in ms. */
  readonly waits: number[] = [];
  readonly sleep = async (ms: number): Promise<void> => void this.waits.push(ms);
  /** The texts that writeText wrote, in their order. */
  readonly writes: string[] = [];

  add(path: string, kind: EntryKind = "file", mtimeMs = OLD, text?: string): this {
    const parts = key(path).split("/");
    for (let at = 2; at < parts.length; at++) {
      const parent = parts.slice(0, at).join("/");
      if (!this.nodes.has(parent)) this.nodes.set(parent, { kind: "dir", mtimeMs: OLD });
    }
    this.nodes.set(key(path), { kind, mtimeMs, ...(text === undefined ? {} : { text }) });
    return this;
  }

  /** This function adds a link with its target, as a junction or a symbolic link. `null` makes a link that cannot be read. */
  link(path: string, target: string | null): this {
    this.add(path, "link");
    if (target !== null) (this.nodes.get(key(path)) as Node).target = target;
    return this;
  }

  /** This function adds a main checkout with its linked trees. Each linked tree gets a `.git` file and a git folder. */
  repo(name: string, trees: Tree[] = []): this {
    const main = `${ROOT}/${name}`;
    this.add(`${main}/.git`, "dir").add(`${main}/package.json`);
    this.trees.set(key(main), [{ path: main, branch: "main" }, ...trees]);
    for (const tree of trees) {
      const id = tree.path.split("/").pop() as string;
      // The HEAD file names the branch, and the branch names the commit of the porcelain. A detached tree names the commit.
      this.add(`${main}/.git/worktrees/${id}/HEAD`, "file", OLD, tree.branch === undefined ? `${headOf(tree.path)}\n` : `ref: refs/heads/${tree.branch}\n`).add(`${main}/.git/worktrees/${id}/index`);
      if (tree.branch !== undefined) this.add(`${main}/.git/refs/heads/${tree.branch}`, "file", OLD, `${headOf(tree.path)}\n`);
      this.add(`${main}/.git/worktrees/${id}/gitdir`, "file", OLD, `${tree.path}/.git\n`).add(`${main}/.git/worktrees/${id}/commondir`, "file", OLD, "../..\n");
      if (tree.prunable !== true) this.add(`${tree.path}/.git`, "file", OLD, `gitdir: ${main}/.git/worktrees/${id}\n`).add(`${tree.path}/src/a.ts`);
    }
    return this;
  }

  entries(path: string): { name: string; kind: EntryKind }[] | null {
    const base = key(path);
    if (this.nodes.get(base)?.kind !== "dir") return null;
    const list: { name: string; kind: EntryKind }[] = [];
    for (const [each, node] of this.nodes) {
      if (!each.startsWith(`${base}/`)) continue;
      const rest = each.slice(base.length + 1);
      if (!rest.includes("/")) list.push({ name: rest, kind: node.kind });
    }
    return list;
  }

  stat(path: string): { kind: EntryKind; mtimeMs: number } | null {
    const node = this.nodes.get(key(path));
    return node === undefined ? null : { kind: node.kind, mtimeMs: node.mtimeMs };
  }

  readText(path: string): string | null {
    return this.nodes.get(key(path))?.text ?? null;
  }

  readLink(path: string): string | null {
    const node = this.nodes.get(key(path));
    return node?.kind === "link" ? (node.target ?? null) : null;
  }

  remove(path: string): void {
    const base = key(path);
    this.removed.push(base);
    this.order.push(`rm ${base}`);
    for (const each of [...this.nodes.keys()]) if (each === base || each.startsWith(`${base}/`)) this.nodes.delete(each);
  }

  removeTree(path: string): void {
    if (this.treeError !== null) {
      const error = this.treeError;
      this.treeErrorTimes -= 1;
      if (this.treeErrorTimes <= 0) this.treeError = null;
      if (this.treeDropsGit) this.nodes.delete(`${key(path)}/.git`);
      const base = key(path);
      const files = [...this.nodes.keys()].filter((each) => each.startsWith(`${base}/`) && this.nodes.get(each)?.kind === "file" && each !== `${base}/.git`);
      for (const file of files.slice(0, this.treeFrees)) this.nodes.delete(file);
      throw error;
    }
    this.remove(path);
  }

  /** The paths that unlink refuses, as a link that a process holds open. */
  readonly stuckLinks = new Set<string>();

  unlink(path: string): void {
    const at = key(path);
    if (this.nodes.get(at)?.kind !== "link") throw new Error(`ENOTLINK: not a link, unlink '${path}'`);
    if (this.stuckLinks.has(at)) throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${path}'`), { code: "EPERM" });
    this.order.push(`unlink ${at}`);
    this.nodes.delete(at);
  }

  writeText(path: string, text: string): void {
    this.writes.push(text);
    this.add(path, "file", OLD, text);
  }

  freeMb(): number {
    return 10_000 + this.removed.length;
  }

  #porcelain(main: string): string {
    return (this.trees.get(key(main)) ?? [])
      .map((tree) =>
        [`worktree ${tree.path}`, `HEAD ${headOf(tree.path)}`, tree.branch === undefined ? "detached" : `branch refs/heads/${tree.branch}`, ...(tree.locked === true ? ["locked"] : []), ...(tree.prunable === true ? ["prunable gitdir file points to non-existent location"] : [])].join("\n"),
      )
      .join("\n\n");
  }

  async git(args: readonly string[]): Promise<GitResult> {
    this.gitCalls.push([...args]);
    const [flag, where, command, ...rest] = args[0] === "--no-optional-locks" ? args.slice(1) : args;
    if (flag !== "-C" || where === undefined) return { code: 129, stdout: "", stderr: "usage" };
    const at = key(where);
    const ok = (stdout: string): GitResult => ({ code: 0, stdout, stderr: "" });
    if (command === "worktree" && rest[0] === "list") return this.trees.has(at) ? ok(`${this.#porcelain(where)}\n`) : { code: 128, stdout: "", stderr: "fatal: not a git repository" };
    if (command === "status") return ok(this.dirty.has(at) ? " M src/a.ts\n" : "");
    if (command === "ls-files") {
      // The main checkout tracks each file that it has.
      const files = rest.slice(1).flatMap((folder) => [...this.nodes].filter(([each, node]) => node.kind === "file" && each.startsWith(`${at}/${folder}/`)).map(([each]) => each.slice(at.length + 1)));
      return ok(files.map((file) => `${file}\n`).join(""));
    }
    if (command === "rev-list" && rest[0] === "--parents") {
      // One rev-list for a main checkout: the commits of each HEAD that are on no remote, each with its parent.
      const heads = rest.slice(1, rest.indexOf("--not"));
      const lines: string[] = [];
      for (const head of heads) {
        const tree = [...this.trees.values()].flat().find((each) => headOf(each.path) === head);
        if (tree === undefined) return { code: 128, stdout: "", stderr: `fatal: bad revision '${head}'` };
        const count = this.unpushed.get(key(tree.path)) ?? 0;
        const commit = (step: number): string => (step === 0 ? head : `${head}~${step}`);
        for (let step = 0; step < count; step++) lines.push(`${commit(step)} ${step + 1 === count ? "pushed" : commit(step + 1)}`);
      }
      return ok(lines.map((line) => `${line}\n`).join(""));
    }
    if (command === "rev-list") return ok(`${this.unpushed.get(at) ?? 0}\n`);
    if (command === "check-ignore") {
      // The fake .gitignore: node_modules/, dist/ and coverage/, with the slash, the common form. git gives each ignored path
      // as the call gave it. The slash matches only a folder: git for Windows reads a junction as a link, so a link is not
      // ignored (H260).
      const paths = rest.slice(1).filter((path) => ["node_modules", "dist", "coverage"].includes(trimEndSlashes(path).split("/").pop() ?? "") && this.nodes.get(`${at}/${trimEndSlashes(path)}`)?.kind !== "link");
      return paths.length === 0 ? { code: 1, stdout: "", stderr: "" } : ok(`${paths.join("\n")}\n`);
    }
    if (command === "worktree" && rest[0] === "prune") {
      this.order.push(`prune ${at}`);
      this.trees.set(at, (this.trees.get(at) ?? []).filter((tree) => tree.prunable !== true));
      return ok("");
    }
    if (command === "worktree" && rest[0] === "remove") {
      const target = key(rest.at(-1) as string);
      this.order.push(`git remove ${target}`);
      if (this.removeMode === "refuse") return { code: 128, stdout: "", stderr: `fatal: '${target}' contains modified or untracked files, use --force to delete it` };
      this.trees.set(at, (this.trees.get(at) ?? []).filter((tree) => key(tree.path) !== target));
      // git deletes the git folder of the tree, also when the delete of the tree fails partway.
      const admin = `${at}/.git/worktrees/${target.split("/").pop() as string}`;
      for (const each of [...this.nodes.keys()]) if (each === admin || each.startsWith(`${admin}/`)) this.nodes.delete(each);
      if (this.removeMode === "partial") {
        this.nodes.delete(`${target}/src/a.ts`);
        return { code: 255, stdout: "", stderr: `error: failed to delete '${target}': Directory not empty` };
      }
      for (const each of [...this.nodes.keys()]) if (each === target || each.startsWith(`${target}/`)) this.nodes.delete(each);
      return ok("");
    }
    return { code: 1, stdout: "", stderr: `fake git: no answer for ${args.join(" ")}` };
  }

  /** This function tells if a git call used `--force`. */
  forced(): boolean {
    return this.gitCalls.some((call) => call.includes("--force") || call.includes("-f"));
  }

  exists(path: string): boolean {
    return this.nodes.has(key(path));
  }
}

const options = (fake: Fake): { roots: string[]; runner: Fake; now: number; platform: "linux" } => ({ roots: [ROOT], runner: fake, now: NOW, platform: "linux" });

describe("parsePorcelain", () => {
  it("reads the main checkout, a branch, a detached HEAD, a lock, a prunable tree and a bare entry", () => {
    const text = [
      "worktree /r/git/app\nHEAD aaa\nbranch refs/heads/main",
      "worktree /r/git/app-wt/one\nHEAD bbb\nbranch refs/heads/feature/one\nlocked reason",
      "worktree /r/git/app-wt/two\nHEAD ccc\ndetached\nprunable gitdir file points to non-existent location",
      "worktree /r/git/bare.git\nbare",
    ].join("\n\n");
    const entries = parsePorcelain(`${text}\n`);
    expect(entries.map((entry) => entry.path)).toEqual(["/r/git/app", "/r/git/app-wt/one", "/r/git/app-wt/two", "/r/git/bare.git"]);
    expect(entries[1]).toMatchObject({ branch: "feature/one", locked: true, prunable: false });
    expect(entries[2]).toMatchObject({ branch: null, locked: false, prunable: true });
    expect(entries[3]?.bare).toBe(true);
  });

  it("reads Windows line ends", () => {
    expect(parsePorcelain("worktree D:/git/app\r\nHEAD a\r\nbranch refs/heads/main\r\n\r\nworktree D:/git/app-wt/x\r\nHEAD b\r\ndetached\r\n").map((entry) => entry.path)).toEqual(["D:/git/app", "D:/git/app-wt/x"]);
  });
});

describe("classifyWorktree", () => {
  const base = { exists: true, prunable: false, locked: false, dirty: false, unpushed: 0, changedAt: OLD, now: NOW, idleMs: 86_400_000 };

  it("gives each state", () => {
    expect(classifyWorktree(base).state).toBe("removable");
    expect(classifyWorktree({ ...base, changedAt: FRESH }).state).toBe("active");
    expect(classifyWorktree({ ...base, dirty: true })).toEqual({ state: "keep", reasons: ["changes that are not committed"] });
    expect(classifyWorktree({ ...base, unpushed: 2 })).toEqual({ state: "keep", reasons: ["2 commits that are not on a remote"] });
    expect(classifyWorktree({ ...base, locked: true }).state).toBe("keep");
    expect(classifyWorktree({ ...base, prunable: true }).state).toBe("broken");
    expect(classifyWorktree({ ...base, exists: false }).state).toBe("broken");
  });

  it("counts a fact that git could not read against the removal", () => {
    expect(classifyWorktree({ ...base, dirty: null }).state).toBe("keep");
    expect(classifyWorktree({ ...base, unpushed: null }).state).toBe("keep");
    expect(classifyWorktree({ ...base, changedAt: null }).state).toBe("active");
  });
});

describe("scanWorktrees", () => {
  it("gives the state of each linked tree, and never lists a main checkout as a tree", async () => {
    const fake = new Fake().repo("app", [
      { path: `${ROOT}/app-wt/idle`, branch: "idle" },
      { path: `${ROOT}/app-wt/busy`, branch: "busy" },
      { path: `${ROOT}/app-wt/dirty`, branch: "dirty" },
      { path: `${ROOT}/app-wt/ahead`, branch: "ahead" },
      { path: `${ROOT}/app-wt/gone`, branch: "gone", prunable: true },
      { path: "/elsewhere/app-x", branch: "x" },
    ]);
    fake.add(`${ROOT}/app-wt/busy/notes.md`, "file", FRESH);
    fake.dirty.add(`${ROOT}/app-wt/dirty`);
    fake.unpushed.set(`${ROOT}/app-wt/ahead`, 3);
    const scan = await scanWorktrees(options(fake));
    const state = Object.fromEntries(scan.trees.map((tree) => [tree.path, tree.state]));
    expect(state).toEqual({
      [`${ROOT}/app-wt/idle`]: "removable",
      [`${ROOT}/app-wt/busy`]: "active",
      [`${ROOT}/app-wt/dirty`]: "keep",
      [`${ROOT}/app-wt/ahead`]: "keep",
      [`${ROOT}/app-wt/gone`]: "broken",
      "/elsewhere/app-x": "removable",
    });
    expect(scan.mains.map(key)).toEqual([`${ROOT}/app`]);
    expect(scan.trees.find((tree) => tree.path === "/elsewhere/app-x")?.inRoots).toBe(false);
  });

  it("uses the git HEAD and index for the idle time, and not node_modules", async () => {
    const fake = new Fake().repo("app", [{ path: `${ROOT}/app-wt/t`, branch: "t" }]);
    fake.add(`${ROOT}/app-wt/t/node_modules`, "dir", FRESH);
    expect((await scanWorktrees(options(fake))).trees[0]?.state).toBe("removable");
    fake.add(`${ROOT}/app/.git/worktrees/t/index`, "file", FRESH);
    expect((await scanWorktrees(options(fake))).trees[0]?.state).toBe("active");
  });

  it("finds the orphans next to a main checkout and in its -wt folder, with their newest time", async () => {
    const fake = new Fake().repo("algebra", [{ path: `${ROOT}/algebra-wt/live`, branch: "live" }]).repo("algebra-tools");
    fake.add(`${ROOT}/algebra-a13-packing/src/pack.ts`, "file", FRESH);
    fake.add(`${ROOT}/algebra-a13-packing/node_modules/x/index.js`, "file", NOW);
    fake.add(`${ROOT}/algebra-wt/left/README.md`);
    fake.add(`${ROOT}/algebra-wt/empty/node_modules/x.js`);
    fake.add(`${ROOT}/other/notes.md`);
    const scan = await scanWorktrees(options(fake));
    expect(scan.orphans.map((orphan) => key(orphan.path)).sort()).toEqual([`${ROOT}/algebra-a13-packing`, `${ROOT}/algebra-wt/left`]);
    expect(scan.orphans.find((orphan) => key(orphan.path).endsWith("packing"))).toMatchObject({ repo: "algebra", newestMs: FRESH });
    expect(summarize(scan).counts).toMatchObject({ orphan: 2, removable: 1 });
  });

  it("reads only the main checkouts of the option mains, with their trees and orphans (h265)", async () => {
    const fake = new Fake().repo("app", [{ path: `${ROOT}/app-wt/one`, branch: "one" }]).repo("lib", [{ path: `${ROOT}/lib-wt/two`, branch: "two" }]);
    fake.add(`${ROOT}/app-wt/left/README.md`);
    fake.add(`${ROOT}/lib-wt/left/README.md`);
    const all = await scanWorktrees(options(fake));
    expect(all.mains.map(key).sort()).toEqual([`${ROOT}/app`, `${ROOT}/lib`]);
    const before = fake.gitCalls.length;
    const one = await scanWorktrees({ ...options(fake), mains: [`${ROOT}/lib`, `${ROOT}/lib`] });
    expect(one.mains.map(key)).toEqual([`${ROOT}/lib`]);
    expect(one.trees.map((tree) => key(tree.path))).toEqual([`${ROOT}/lib-wt/two`]);
    expect(one.trees[0]?.inRoots).toBe(true);
    expect(one.orphans.map((orphan) => key(orphan.path))).toEqual([`${ROOT}/lib-wt/left`]);
    // No git command reads the main checkout app.
    expect(fake.gitCalls.slice(before).some((call) => call.join(" ").includes(`${ROOT}/app`))).toBe(false);
  });

  it("waits the git gap before the start of each git command, and gives the same states as a scan with no wait (H198)", async () => {
    const make = (): Fake => {
      const fake = new Fake().repo("app", [
        { path: `${ROOT}/app-wt/a`, branch: "a" },
        { path: `${ROOT}/app-wt/b`, branch: "b" },
        { path: `${ROOT}/app-wt/c`, branch: "c" },
      ]);
      fake.dirty.add(`${ROOT}/app-wt/b`);
      return fake;
    };
    const plain = await scanWorktrees(options(make()));
    const fake = make();
    const waits: { ms: number; startedBefore: number }[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push({ ms, startedBefore: fake.gitCalls.length });
    };
    const spaced = await scanWorktrees({ ...options(fake), gitGapMs: 500, sleep });
    expect(spaced.trees.map((tree) => tree.state)).toEqual(plain.trees.map((tree) => tree.state));
    // 1 worktree list, 1 rev-list for the main checkout (h242), and 1 git status for each of the 3 idle trees. Each wait
    // comes before the start of its own git command.
    expect(fake.gitCalls).toHaveLength(5);
    expect(waits.map((wait) => wait.ms)).toEqual(Array.from({ length: 5 }, () => 500));
    expect(waits.map((wait) => wait.startedBefore)).toEqual([0, 1, 2, 3, 4]);
    const none: number[] = [];
    await scanWorktrees({ ...options(make()), gitGapMs: 0, sleep: async (ms) => void none.push(ms) });
    expect(none).toEqual([]);
  });
});

describe("worktreeRulesSource", () => {
  it("gives the source of the rules of the cleanup", () => {
    const source = worktreeRulesSource();
    expect(source).toContain("export function classifyWorktree");
    expect(source).toContain("export function refusal");
  });
});

describe("refusal", () => {
  const fake = new Fake().repo("app");
  fake.add(`${ROOT}/nested/inner/.git`, "dir");
  const context = { roots: [ROOT], mains: [`${ROOT}/app`, `${ROOT}/nested/inner`], runner: fake, platform: "linux" as const };

  it("refuses a path outside the roots, a root, a main checkout and a folder that holds one", () => {
    expect(refusal("/tmp/app-wt/x", context)).toMatch(/outside the roots/);
    expect(refusal(ROOT, context)).toMatch(/outside the roots/);
    expect(refusal(`${ROOT}/app`, context)).toMatch(/main checkout/);
    expect(refusal(`${ROOT}/nested`, context)).toMatch(/main checkout/);
    expect(refusal("app-wt/x", context)).toMatch(/not an absolute path/);
    expect(refusal(`${ROOT}/app-wt/x`, context)).toBeNull();
  });

  it("refuses a folder with a .git folder", () => {
    fake.add(`${ROOT}/app-wt/clone/.git`, "dir");
    expect(refusal(`${ROOT}/app-wt/clone`, context)).toMatch(/\.git folder/);
  });
});

describe("removeWorktree", () => {
  const tree = `${ROOT}/app-wt/t`;
  const make = (): Fake => new Fake().repo("app", [{ path: tree, branch: "t" }]);
  const record = "/r/state/removals.json";
  const remove = (fake: Fake, path = tree, main = `${ROOT}/app`, platform: NodeJS.Platform = "linux", backup?: boolean) =>
    removeWorktree(path, { roots: [ROOT], mains: [`${ROOT}/app`], runner: fake, main, platform, record, sleep: fake.sleep, backup });
  /** This function makes the next `times` deletes of the rest throw the error of a lock. */
  const lockFor = (fake: Fake, times: number, code = "EBUSY"): void => {
    fake.treeError = Object.assign(new Error(`${code}: resource busy or locked, rmdir '${tree}'`), { code });
    fake.treeErrorTimes = times;
  };
  const entries = (fake: Fake): string[] => readRemovals(record, fake).map((entry) => key(entry.path));
  const changed = (fake: Fake): boolean => fake.removed.length > 0 || fake.order.length > 0;

  it("refuses a tree with changes when the backups are off, and changes nothing", async () => {
    const fake = make();
    fake.add(`${tree}/node_modules/x.js`);
    fake.dirty.add(tree);
    const result = await remove(fake, tree, `${ROOT}/app`, "linux", false);
    expect(result).toMatchObject({ ok: false });
    expect(result.refused).toMatch(/changes that are not committed/);
    expect(changed(fake)).toBe(false);
    expect(fake.exists(`${tree}/node_modules/x.js`)).toBe(true);
  });

  it("refuses a tree with commits that are on no remote when the backups are off", async () => {
    const fake = make();
    fake.unpushed.set(tree, 1);
    expect((await remove(fake, tree, `${ROOT}/app`, "linux", false)).refused).toMatch(/1 commit that is not on a remote/);
    expect(changed(fake)).toBe(false);
  });

  it("keeps a tree with changes or commits on no remote when it has no remote for a backup, and changes nothing", async () => {
    const fake = make();
    fake.add(`${tree}/node_modules/x.js`);
    fake.dirty.add(tree);
    fake.unpushed.set(tree, 2);
    const result = await remove(fake);
    expect(result).toMatchObject({ ok: false });
    expect(result.refused).toMatch(/has no remote for a backup/);
    expect(changed(fake)).toBe(false);
    expect(fake.exists(`${tree}/node_modules/x.js`)).toBe(true);
    expect(fake.gitCalls.some((call) => call.includes("push") || call.includes("commit-tree"))).toBe(false);
  });

  it("refuses a locked tree, a path that git does not list, the main checkout and a path outside the roots", async () => {
    const locked = new Fake().repo("app", [{ path: tree, branch: "t", locked: true }]);
    expect((await remove(locked)).refused).toMatch(/locked/);
    const fake = make();
    fake.add(`${ROOT}/app-wt/unknown/src/a.ts`);
    expect((await remove(fake, `${ROOT}/app-wt/unknown`)).refused).toMatch(/does not list/);
    expect((await remove(fake, `${ROOT}/app`)).refused).toMatch(/main checkout/);
    expect((await remove(fake, "/tmp/elsewhere")).refused).toMatch(/outside the roots/);
    expect(changed(fake) || changed(locked)).toBe(false);
  });

  it("deletes each node_modules of a workspace before git, and does not follow a link", async () => {
    const fake = make();
    fake.add(`${tree}/node_modules/.pnpm/a/node_modules/a/index.js`);
    fake.add(`${tree}/packages/one/node_modules/b/index.js`);
    fake.add(`${tree}/packages/two/node_modules/c/index.js`);
    fake.add(`${tree}/packages/two/src/deep/lib/node_modules/d.js`);
    fake.add(`${tree}/packages/linked`, "link");
    fake.add(`${tree}/.git/node_modules`, "dir");
    expect(findNodeModules(tree, fake).map(key)).toEqual([
      `${tree}/node_modules`,
      `${tree}/packages/one/node_modules`,
      `${tree}/packages/two/node_modules`,
      `${tree}/packages/two/src/deep/lib/node_modules`,
    ]);
    const result = await remove(fake);
    expect(result.ok).toBe(true);
    expect(result.nodeModules).toHaveLength(4);
    const gitAt = fake.order.findIndex((step) => step.startsWith("git remove"));
    expect(gitAt).toBe(5);
    expect(fake.order.slice(0, 4).every((step) => step.startsWith("rm ") && step.endsWith("/node_modules"))).toBe(true);
    // H260: the link goes before git runs. Its target stays.
    expect(fake.order[4]).toBe(`unlink ${tree}/packages/linked`);
    expect(result.unlinked?.map(key)).toEqual([`${tree}/packages/linked`]);
    expect(fake.exists(tree)).toBe(false);
    expect(fake.forced()).toBe(false);
    // The entry was there during the removal, and it went after the delete that worked.
    expect(fake.writes.map((text) => (JSON.parse(text) as unknown[]).length)).toEqual([1, 0]);
    expect(entries(fake)).toEqual([]);
  });

  it("unlinks a node_modules link that the ignore rule skips before git runs, and keeps its target (H260)", async () => {
    const fake = make();
    fake.add(`${ROOT}/app/node_modules/x/index.js`);
    fake.link(`${tree}/node_modules`, `${ROOT}/app/node_modules`);
    fake.link(`${tree}/packages/one/node_modules`, `${ROOT}/app/node_modules`);
    const result = await remove(fake);
    expect(result).toMatchObject({ ok: true, refused: null, nodeModules: [] });
    expect(result.unlinked?.map(key).sort()).toEqual([`${tree}/node_modules`, `${tree}/packages/one/node_modules`]);
    const gitAt = fake.order.findIndex((step) => step.startsWith("git remove"));
    expect(fake.order.slice(0, gitAt).sort()).toEqual([`unlink ${tree}/node_modules`, `unlink ${tree}/packages/one/node_modules`]);
    expect(result.steps.filter((step) => step.startsWith("Unlinked "))).toHaveLength(2);
    expect(fake.exists(`${ROOT}/app/node_modules/x/index.js`)).toBe(true);
  });

  it("stops before git while a link of the tree cannot be unlinked, and keeps the tree (H260)", async () => {
    const fake = make();
    fake.link(`${tree}/node_modules`, `${ROOT}/app/node_modules`);
    fake.link(`${tree}/cache`, `${ROOT}/cache`);
    fake.stuckLinks.add(`${tree}/node_modules`);
    const result = await remove(fake);
    expect(result).toMatchObject({ ok: false, refused: null });
    expect(result.unlinked?.map(key)).toEqual([`${tree}/cache`]);
    expect(result.steps.some((step) => key(step).startsWith(key(`Could not unlink ${tree}/node_modules: EPERM`)))).toBe(true);
    expect(result.steps.at(-1)).toMatch(/^A link is still in the tree: .*node_modules\. git worktree remove can delete the files of the target of a link, so the tree stays\.$/);
    expect(fake.order.some((step) => step.startsWith("git remove"))).toBe(false);
    expect(fake.exists(`${tree}/src/a.ts`)).toBe(true);
    // The tree stays listed, so the next run examines it again: no entry stays in the record.
    expect(entries(fake)).toEqual([]);
  });

  it("stops when git fails and still lists the tree, and keeps the folder", async () => {
    const fake = make();
    fake.removeMode = "refuse";
    const result = await remove(fake);
    expect(result.ok).toBe(false);
    expect(result.steps.join(" ")).toMatch(/still lists the tree/);
    expect(fake.exists(`${tree}/src/a.ts`)).toBe(true);
    expect(fake.removed.some((path) => path === key(tree))).toBe(false);
    expect(fake.forced()).toBe(false);
    expect(entries(fake)).toEqual([]);
  });

  it("deletes the rest of the folder when git fails partway after it unregisters the tree", async () => {
    const fake = make();
    fake.add(`${tree}/packages/one/node_modules/b.js`);
    fake.removeMode = "partial";
    const result = await remove(fake);
    expect(result.steps.join(" ")).toMatch(/failed to delete/);
    expect(result.ok).toBe(true);
    expect(fake.removed.at(-1)).toBe(key(tree));
    expect(fake.exists(tree)).toBe(false);
  });

  it("finishes in a second run a tree whose first delete failed after git unregistered it, from the entry of the first run (H235)", async () => {
    const fake = make();
    fake.removeMode = "partial";
    lockFor(fake, 1 + DELETE_RETRY_MS.length);
    const first = await remove(fake);
    expect(first).toMatchObject({ ok: false, refused: null });
    expect(fake.waits).toEqual([...DELETE_RETRY_MS]);
    expect(first.steps.join(" ")).toMatch(/Could not delete the rest of the folder \(EBUSY\)/);
    expect(first.steps.join(" ")).toMatch(new RegExp(`Run headroom worktree remove ${tree} again`));
    expect(fake.exists(`${tree}/.git`)).toBe(true);
    expect(fake.exists(`${ROOT}/app/.git/worktrees/t`)).toBe(false);
    expect((fake.trees.get(key(`${ROOT}/app`)) ?? []).some((each) => key(each.path) === key(tree))).toBe(false);
    expect(entries(fake)).toEqual([key(tree)]);
    const dry = await removeWorktree(tree, { roots: [ROOT], mains: [`${ROOT}/app`], runner: fake, main: `${ROOT}/app`, platform: "linux", dryRun: true, record });
    expect(dry).toMatchObject({ ok: true, refused: null });
    expect(fake.exists(`${tree}/.git`)).toBe(true);
    expect(entries(fake)).toEqual([key(tree)]);
    const second = await remove(fake);
    expect(second).toMatchObject({ ok: true, refused: null });
    expect(second.steps.join(" ")).toMatch(/stopped partway/);
    expect(fake.exists(tree)).toBe(false);
    expect(entries(fake)).toEqual([]);
    expect(fake.order.filter((step) => step.startsWith("git remove"))).toHaveLength(1);
    expect(fake.forced()).toBe(false);
    expect(fake.gitCalls.some((call) => call.includes("branch"))).toBe(false);
  });

  it("refuses the same half-removed tree when the first run wrote no entry, and changes nothing (H235)", async () => {
    const fake = make();
    fake.removeMode = "partial";
    lockFor(fake, 1 + DELETE_RETRY_MS.length);
    const first = await removeWorktree(tree, { roots: [ROOT], mains: [`${ROOT}/app`], runner: fake, main: `${ROOT}/app`, platform: "linux", sleep: fake.sleep });
    expect(first.ok).toBe(false);
    expect(fake.writes).toEqual([]);
    const removedBefore = fake.removed.length;
    const second = await remove(fake);
    expect(second.refused).toMatch(/does not list .* headroom did not start a removal of this tree/);
    expect(fake.removed.length).toBe(removedBefore);
    expect(fake.exists(`${tree}/.git`)).toBe(true);
  });

  it("finishes a tree whose first delete stopped at the folder itself, with no .git file left (H235)", async () => {
    const fake = make();
    fake.removeMode = "partial";
    fake.add(`${tree}/packages/one/b.ts`);
    fake.treeDropsGit = true;
    // The first try frees the .git file, so the delete waits 1 s and then tries 1 + 3 more times before it stops.
    lockFor(fake, 2 + DELETE_RETRY_MS.length);
    expect((await remove(fake)).ok).toBe(false);
    expect(fake.exists(`${tree}/.git`)).toBe(false);
    expect(fake.exists(`${tree}/packages/one/b.ts`)).toBe(true);
    expect(entries(fake)).toEqual([key(tree)]);
    const second = await remove(fake);
    expect(second).toMatchObject({ ok: true, refused: null });
    expect(fake.exists(tree)).toBe(false);
    expect(entries(fake)).toEqual([]);
  });

  it("refuses an unlisted path with no entry, an entry of another main, a git folder that exists or a git folder elsewhere (H235)", async () => {
    const fake = make();
    fake.add(`${ROOT}/app-wt/unknown/src/a.ts`);
    fake.add(`${ROOT}/app-wt/ghost/.git`, "file", OLD, `gitdir: ${ROOT}/app/.git/worktrees/ghost\n`).add(`${ROOT}/app/.git/worktrees/ghost/HEAD`);
    fake.add(`${ROOT}/app-wt/other/.git`, "file", OLD, `gitdir: ${ROOT}/lib/.git/worktrees/other\n`);
    fake.add(`${ROOT}/app-wt/up/.git`, "file", OLD, `gitdir: ${ROOT}/app/.git/worktrees/../up\n`);
    fake.add(`${ROOT}/lib/.git`, "dir");
    fake.trees.set(key(`${ROOT}/lib`), [{ path: `${ROOT}/lib`, branch: "main" }]);
    const entry = (name: string, main = `${ROOT}/app`): { path: string; main: string; at: string } => ({ path: `${ROOT}/app-wt/${name}`, main, at: new Date(NOW).toISOString() });
    fake.add(record, "file", OLD, JSON.stringify([entry("ghost"), entry("other"), entry("up"), entry("elsewhere", `${ROOT}/lib`)]));
    fake.add(`${ROOT}/app-wt/elsewhere/src/a.ts`);
    const reason = async (path: string, main?: string): Promise<string> => (await remove(fake, path, main)).refused ?? "";
    expect(await reason(`${ROOT}/app-wt/unknown`)).toMatch(/does not list .* headroom did not start a removal of this tree/);
    expect(await reason(`${ROOT}/app-wt/elsewhere`)).toMatch(/headroom did not start a removal of this tree/);
    expect(await reason(`${ROOT}/app-wt/ghost`)).toMatch(/does not list .* still exists/);
    expect(await reason(`${ROOT}/app-wt/other`)).toMatch(/does not list .* is not in/);
    expect(await reason(`${ROOT}/app-wt/up`)).toMatch(/does not list .* is not in/);
    expect(changed(fake)).toBe(false);
    expect(fake.writes).toEqual([]);
    expect(fake.exists(`${ROOT}/app-wt/unknown/src/a.ts`) && fake.exists(`${ROOT}/app-wt/ghost/.git`) && fake.exists(`${ROOT}/app-wt/elsewhere/src/a.ts`)).toBe(true);
  });

  it("refuses a tree that holds the folder of a job that runs or waits, and names the job", async () => {
    const fake = make();
    const lease = (state: string, folder?: string) => ({ job: "tests of app", id: "ab12", state, folder });
    const refused = async (...leases: ReturnType<typeof lease>[]): Promise<string | null> =>
      (await removeWorktree(tree, { roots: [ROOT], mains: [`${ROOT}/app`], runner: fake, main: `${ROOT}/app`, platform: "linux", dryRun: true, jobs: () => jobFolders(leases) })).refused;
    expect(await refused(lease("granted", tree))).toMatch(/is the folder of a job: tests of app \(lease ab12, running, in .*Wait for its end, or stop it/);
    expect(await refused(lease("waiting", `${tree}/packages/one`))).toMatch(/tests of app \(lease ab12, waiting/);
    expect(await refused(lease("granted", tree), lease("waiting", tree))).toMatch(/the folder of 2 jobs/);
    // An ended job, a job of an older client, and a folder with the same start of the name hold nothing.
    expect(await refused(lease("released", tree), lease("granted"), lease("granted", `${tree}-2`), lease("granted", `${ROOT}/app`))).toBeNull();
  });

  it("removes an empty folder that git does not list, with no entry in the record", async () => {
    const fake = make();
    const empty = `${ROOT}/app-wt/left`;
    fake.add(empty, "dir");
    const result = await remove(fake, empty);
    expect(result).toMatchObject({ ok: true, refused: null, rest: { before: 1, after: 0 } });
    expect(result.steps[0]).toMatch(/git does not list the folder\. The folder is empty/);
    expect(fake.exists(empty)).toBe(false);
    expect(fake.waits).toEqual([]);
  });

  it.each(["linux", "win32"] as const)("tries again when the first delete of an empty folder fails (%s)", async (platform) => {
    const fake = make();
    const empty = `${ROOT}/app-wt/left`;
    fake.add(empty, "dir");
    lockFor(fake, 1, "EPERM");
    const result = await removeEmptyFolder(empty, { roots: [ROOT], mains: [`${ROOT}/app`], runner: fake, platform, sleep: fake.sleep });
    expect(result).toMatchObject({ ok: true, refused: null });
    expect(result.steps.at(-1)).toBe("The empty folder was deleted in 2 tries.");
    expect(fake.waits).toEqual([DELETE_RETRY_MS[0]]);
    expect(fake.exists(empty)).toBe(false);
  });

  it("stops after the waits when an empty folder stays locked, and names its holders", async () => {
    const fake = make();
    const empty = `${ROOT}/app-wt/left`;
    fake.add(empty, "dir");
    lockFor(fake, 99);
    const holders = async () => [];
    const result = await removeEmptyFolder(empty, { roots: [ROOT], mains: [`${ROOT}/app`], runner: fake, platform: "win32", sleep: fake.sleep, holders });
    expect(result).toMatchObject({ ok: false, refused: null, rest: { before: 1, after: 1 } });
    expect(fake.waits).toEqual([...DELETE_RETRY_MS]);
    expect(result.steps.join(" ")).toMatch(/EBUSY.*still there after 4 tries/);
  });

  it("refuses an empty folder outside the roots, one that git still names and one with an entry", async () => {
    const fake = make();
    const options = { roots: [ROOT], mains: [`${ROOT}/app`], runner: fake, platform: "linux" as const, sleep: fake.sleep };
    fake.add("/r/elsewhere", "dir");
    expect((await removeEmptyFolder("/r/elsewhere", options)).refused).toMatch(/outside the roots/);
    fake.add(`${ROOT}/app-wt/named`, "dir").add(`${ROOT}/app/.git/worktrees/named/gitdir`, "file", OLD, `${ROOT}/app-wt/named/.git\n`);
    expect((await removeEmptyFolder(`${ROOT}/app-wt/named`, options)).refused).toMatch(/still names .* as a worktree/);
    fake.add(`${ROOT}/app-wt/full/a.txt`);
    expect((await removeEmptyFolder(`${ROOT}/app-wt/full`, options)).refused).toMatch(/is not an empty folder/);
    expect(changed(fake)).toBe(false);
  });

  it("drops an old entry when git lists a tree at that path again", async () => {
    const fake = make();
    fake.add(record, "file", OLD, JSON.stringify([{ path: tree, main: `${ROOT}/app`, at: new Date(OLD).toISOString() }]));
    fake.dirty.add(tree);
    expect((await remove(fake, tree, `${ROOT}/app`, "linux", false)).refused).toMatch(/changes that are not committed/);
    expect(entries(fake)).toEqual([]);
    expect(fake.removed).toEqual([]);
  });

  it("removes a tree with no install in one call when a short lock stops the first two deletes of the rest (h237)", async () => {
    const fake = make();
    fake.removeMode = "partial";
    fake.add(`${tree}/docs/a.md`).add(`${tree}/docs/b.md`);
    lockFor(fake, 2);
    const result = await remove(fake);
    expect(result).toMatchObject({ ok: true, refused: null });
    expect(fake.exists(tree)).toBe(false);
    expect(fake.waits).toEqual([1000, 2000]);
    expect(result.steps.join(" ")).toMatch(/The delete stopped with EBUSY, and \d+ entries are left\. It tries again in 1 s\./);
    expect(result.steps.join(" ")).toMatch(/needed 3 tries/);
    expect(result.rest?.after).toBe(0);
    expect(entries(fake)).toEqual([]);
  });

  it("keeps the delete going while each try frees part of the rest, and waits only 1 s after a try with progress (h237)", async () => {
    const fake = make();
    fake.removeMode = "partial";
    for (const name of ["a", "b", "c", "d", "e"]) fake.add(`${tree}/docs/${name}.md`);
    lockFor(fake, 6);
    fake.treeFrees = 1;
    const result = await remove(fake);
    expect(result).toMatchObject({ ok: true, refused: null });
    // Each of the 6 failed tries freed one file, so no wait grew past 1 s.
    expect(fake.waits).toEqual([1000, 1000, 1000, 1000, 1000, 1000]);
  });

  it("stops after three waits that free nothing, and says how much of the rest it removed (h237)", async () => {
    const fake = make();
    fake.removeMode = "partial";
    fake.add(`${tree}/docs/a.md`);
    lockFor(fake, 100);
    const result = await remove(fake, tree, `${ROOT}/app`, "win32");
    expect(result).toMatchObject({ ok: false, refused: null });
    expect(fake.waits).toEqual([...DELETE_RETRY_MS]);
    const text = result.steps.join(" ");
    expect(text).toMatch(/Files of the tree are left after each try, so a process holds a file of the tree open\./);
    expect(text).toMatch(/The delete removed 0 of \d+ entries in 4 tries\./);
    expect(result.rest?.after).toBe(result.rest?.before);
  });

  it("does not retry on Windows when only empty folders are left, and names the working folder (h237)", async () => {
    const fake = make();
    fake.removeMode = "partial";
    // Each failed delete takes every file, as Windows does when a process has its working folder in packages/one.
    fake.add(`${tree}/packages/one`, "dir");
    lockFor(fake, 100, "EPERM");
    fake.treeFrees = 1000;
    const result = await remove(fake, tree, `${ROOT}/app`, "win32");
    expect(result).toMatchObject({ ok: false, refused: null });
    expect(fake.waits).toEqual([]);
    const text = result.steps.join(" ");
    expect(text).toMatch(/Only empty folders are left, so a process has its working folder in the tree\. A retry cannot end this lock\./);
    expect(text).toMatch(/start headroom worktree remove .* again from the main checkout/);
    expect(text).toMatch(/entries in 1 try\./);
  });

  it("does not retry an error that is not a lock (h237)", async () => {
    const fake = make();
    fake.removeMode = "partial";
    fake.treeError = Object.assign(new Error("ENAMETOOLONG: name too long"), { code: "ENAMETOOLONG" });
    fake.treeErrorTimes = 100;
    const result = await remove(fake);
    expect(result.ok).toBe(false);
    expect(fake.waits).toEqual([]);
    expect(result.steps.join(" ")).toMatch(/\(ENAMETOOLONG\)/);
  });

  it("names the probable cause of EBUSY and EPERM on Windows, and gives the next command", () => {

    const busy = Object.assign(new Error("EPERM: operation not permitted, rmdir 'D:\\git\\app-wt\\t'"), { code: "EPERM" });
    const windows = deleteFailureSteps("D:/git/app-wt/t", busy, "win32").join(" ");
    expect(windows).toMatch(/\(EPERM\)/);
    expect(windows).toMatch(/working folder in the tree/);
    expect(windows).toMatch(/After that process ends, run headroom worktree remove D:\/git\/app-wt\/t again/);
    expect(deleteFailureSteps("/r/git/app-wt/t", busy, "linux").join(" ")).not.toMatch(/working folder/);
  });

  it("names the pid, the owner and the program of each process that uses a held tree, once (H262)", async () => {
    const fake = make();
    fake.removeMode = "partial";
    fake.add(`${tree}/docs/a.md`);
    lockFor(fake, 100, "EPERM");
    let reads = 0;
    const holders = async (path: string) => {
      reads += 1;
      expect(path).toBe(tree);
      return [{ pid: 4321, image: `${tree}/bin/tool.exe`, owner: "tests", imageInTree: true }];
    };
    const result = await removeWorktree(tree, { roots: [ROOT], mains: [`${ROOT}/app`], runner: fake, main: `${ROOT}/app`, platform: "win32", record, sleep: fake.sleep, holders });
    expect(result.ok).toBe(false);
    expect(reads).toBe(1);
    expect(result.steps).toContain(`Process 4321 (owner tests) uses the tree: its program ${tree}/bin/tool.exe is in the tree.`);
  });

  it("changes nothing in a dry run", async () => {
    const fake = make();
    fake.add(`${tree}/node_modules/x.js`);
    const result = await removeWorktree(tree, { roots: [ROOT], mains: [`${ROOT}/app`], runner: fake, main: `${ROOT}/app`, platform: "linux", dryRun: true });
    expect(result.ok).toBe(true);
    expect(changed(fake)).toBe(false);
  });
});

describe("a tree that a git hook runs (H257)", () => {
  const main = `${ROOT}/app`;
  const tree = `${ROOT}/app-wt/push-check`;
  const near = `${ROOT}/app-wt/push-check-2`;
  const make = (): Fake => new Fake().repo("app", [{ path: tree, branch: "push-check" }, { path: near, branch: "push-check-2" }]);
  const context = (fake: Fake) => ({ roots: [ROOT], mains: [main], runner: fake, main, platform: "linux" as const });
  const prePush = (fake: Fake, at = `${main}/.git/hooks/pre-push`): Fake =>
    fake.add(at, "file", OLD, `#!/bin/sh\nrepo=$(git rev-parse --show-toplevel) || exit 1\nexec pnpm -C '${tree}' -s kit private push-check "$1" "$2" --repo "$repo"\n`);

  it("refuses a removal and a dry run of a tree that a pre-push hook names, names the hook, and changes nothing", async () => {
    const fake = prePush(make());
    const result = await removeWorktree(tree, context(fake));
    expect(result.ok).toBe(false);
    expect(result.refused).toBe(`The git hook ${join(main, ".git", "hooks", "pre-push")} names ${tree}, so the hook runs the tree. Point the hook at another place first.`);
    expect(fake.order).toEqual([]);
    expect(fake.removed).toEqual([]);
    expect((await removeWorktree(tree, { ...context(fake), dryRun: true })).refused).toMatch(/pre-push names/);
  });

  it("refuses the delete of the node_modules of the tree the same way", async () => {
    const fake = prePush(make());
    fake.add(`${tree}/node_modules/x.js`);
    const modules = await removeNodeModules(tree, context(fake));
    expect(modules.refused).toMatch(/pre-push names/);
    expect(modules.removed).toEqual([]);
    expect(fake.exists(`${tree}/node_modules/x.js`)).toBe(true);
  });

  it("removes a tree whose name only starts with the name of the hooked tree, and skips a sample hook", async () => {
    const fake = prePush(make());
    fake.add(`${main}/.git/hooks/pre-commit.sample`, "file", OLD, `exec '${near}'\n`);
    const result = await removeWorktree(near, context(fake));
    expect(result.refused).toBeNull();
    expect(result.ok).toBe(true);
    expect(fake.exists(near)).toBe(false);
  });

  it("reads the folder that core.hooksPath names, and a hook that names the tree with backslashes on Windows", async () => {
    const fake = make().add(`${main}/.git/config`, "file", OLD, `[core]\n\tbare = false\n\thooksPath = .githooks\n[remote "origin"]\n\thooksPath = elsewhere\n`);
    prePush(fake, `${main}/.githooks/pre-push`);
    expect((await removeWorktree(tree, context(fake))).refused).toMatch(/\.githooks[\\/]pre-push names/);
    const windows = make().add(`${main}/.git/hooks/pre-push`, "file", OLD, `exec pnpm -C '${tree.replaceAll("/", "\\").toUpperCase()}' kit\n`);
    expect(hookNaming(tree, { ...context(windows), platform: "win32" })?.path).toMatch(/pre-push$/);
    expect(hookNaming(tree, context(windows))).toBeNull();
  });

  it("skips the hooked tree in the cleanup, and removes the other tree", async () => {
    const fake = prePush(make());
    const scan = await scanWorktrees(options(fake));
    const result = await cleanWorktrees(scan, { runner: fake, dryRun: false, platform: "linux", pauseMs: 0 });
    const held = result.actions.find((action) => key(action.path) === tree);
    expect(held).toMatchObject({ action: "skip" });
    expect(held?.detail).toMatch(/pre-push names/);
    expect(fake.exists(tree)).toBe(true);
    expect(fake.exists(near)).toBe(false);
  });

  it("reads the hooks that the caller gives in place of the hooks of the scan", async () => {
    const fake = make();
    const scan = await scanWorktrees(options(fake));
    const hooks = [{ path: "/r/other/.git/hooks/pre-push", text: `exec '${tree}'\n` }];
    const result = await cleanWorktrees(scan, { runner: fake, dryRun: false, platform: "linux", pauseMs: 0, hooks });
    expect(result.actions.find((action) => key(action.path) === tree)?.detail).toMatch(/\/r\/other\/\.git\/hooks\/pre-push names/);
  });

  it("gives hooksPath of the section core only, with or without quotes", () => {
    expect(hooksPathOf(`[core]\n\thooksPath = "D:/hooks"\n`)).toBe("D:/hooks");
    expect(hooksPathOf(`[Core]\nHOOKSPATH=.husky\n`)).toBe(".husky");
    expect(hooksPathOf(`[user]\n\thooksPath = x\n`)).toBeUndefined();
    expect(hooksPathOf("")).toBeUndefined();
  });
});

describe("links into a tree (H223)", () => {
  const main = `${ROOT}/app`;
  const tree = `${ROOT}/app-wt/t`;
  const other = `${ROOT}/app-wt/o`;
  const make = (): Fake => new Fake().repo("app", [{ path: tree, branch: "t" }, { path: other, branch: "o" }]);
  const context = (fake: Fake) => ({ roots: [ROOT], mains: [main], runner: fake, main, platform: "linux" as const });
  const slashes = (text: string | null | undefined): string => (text ?? "").replace(/\\/g, "/");
  const vitest = `${tree}/node_modules/.pnpm/vitest@4/node_modules/vitest`;

  it("finds the checkouts of a repository from the files of git, from the main checkout and from inside a tree", () => {
    const fake = make();
    for (const from of [main, tree, `${tree}/src`]) expect(repoCheckouts(from, fake)?.checkouts.map(key)).toEqual([main, tree, other]);
    const found = repoCheckouts(`${tree}/src`, fake);
    expect([key(found?.top ?? ""), key(found?.main ?? "")]).toEqual([tree, main]);
    expect(repoCheckouts("/r/elsewhere/x", fake)).toBeNull();
  });

  it("holds the removal while a link of the main checkout points into the tree, names the link, and changes nothing", async () => {
    const fake = make();
    fake.link(`${main}/node_modules/vitest`, vitest);
    fake.link(`${main}/node_modules/@scope/core`, `${tree}/packages/core`);
    fake.add(`${vitest}/index.js`);
    const result = await removeWorktree(tree, context(fake));
    expect(result.ok).toBe(false);
    expect(slashes(result.refused)).toContain(`The link ${main}/node_modules/vitest in the checkout ${main} points to ${vitest}. A delete of ${tree} breaks it.`);
    expect(result.refused).toMatch(/1 other link also points/);
    expect(result.refused).toMatch(/Run the install of/);
    expect(fake.order).toEqual([]);
    expect(fake.removed).toEqual([]);
    expect(fake.exists(`${vitest}/index.js`)).toBe(true);
  });

  it("holds a dry run and the delete of the node_modules of the tree the same way", async () => {
    const fake = make();
    fake.link(`${main}/node_modules/vitest`, vitest);
    fake.add(`${vitest}/index.js`);
    expect((await removeWorktree(tree, { ...context(fake), dryRun: true })).refused).toMatch(/points to/);
    const modules = await removeNodeModules(tree, context(fake));
    expect(modules.refused).toMatch(/points to/);
    expect(modules.removed).toEqual([]);
    expect(fake.exists(`${vitest}/index.js`)).toBe(true);
  });

  it("lets the removal go on when the links of the other checkouts point into their own folders or elsewhere", async () => {
    const fake = make();
    fake.link(`${main}/node_modules/vitest`, `${main}/node_modules/.pnpm/vitest@4/node_modules/vitest`);
    fake.link(`${tree}/node_modules/vitest`, vitest);
    fake.link(`${other}/node_modules`, `${main}/node_modules`);
    const result = await removeWorktree(tree, context(fake));
    expect(result.ok).toBe(true);
    expect(result.steps.join(" ")).toMatch(/No link of another checkout points into the tree/);
    expect(fake.exists(tree)).toBe(false);
  });

  it("holds on a link that it cannot read, and on a node_modules of another checkout that is a link into the tree", async () => {
    const unreadable = make();
    unreadable.link(`${main}/node_modules/odd`, null);
    expect((await removeWorktree(tree, context(unreadable))).refused).toMatch(/cannot read the link/);
    const junction = make();
    junction.link(`${other}/node_modules`, `${tree}/node_modules`);
    const refused = (await removeWorktree(tree, context(junction))).refused;
    expect(slashes(refused)).toContain(`The link ${other}/node_modules in the checkout ${other} points to ${tree}/node_modules.`);
    expect(refused).toMatch(/Remove only the link/);
    expect(junction.order).toEqual([]);
  });

  it("skips the tree in the cleanup while a link points into it, and removes the other tree", async () => {
    const fake = make();
    fake.link(`${main}/node_modules/vitest`, vitest);
    const scan = await scanWorktrees(options(fake));
    const result = await cleanWorktrees(scan, { runner: fake, dryRun: false, platform: "linux", pauseMs: 0 });
    const held = result.actions.find((action) => key(action.path) === tree);
    expect(held).toMatchObject({ action: "skip" });
    expect(held?.detail).toMatch(/points to/);
    expect(fake.exists(tree)).toBe(true);
    expect(fake.exists(other)).toBe(false);
  });

  it("skips the delete of the node_modules of a keep tree while a link points into it, also in a dry run", async () => {
    for (const dryRun of [true, false]) {
      const fake = make();
      fake.dirty.add(tree);
      fake.add(`${vitest}/index.js`);
      fake.link(`${main}/node_modules/vitest`, vitest);
      const scan = await scanWorktrees(options(fake));
      const result = await cleanWorktrees(scan, { runner: fake, dryRun, platform: "linux", pauseMs: 0 });
      const held = result.actions.find((action) => key(action.path) === tree);
      expect(held).toMatchObject({ action: "skip" });
      expect(held?.detail).toMatch(/points to/);
      expect(fake.exists(`${vitest}/index.js`)).toBe(true);
    }
  });

  it("does not count the links inside the deleted folder or the links of its own checkout", () => {
    const links = [
      { checkout: tree, link: `${tree}/packages/a/node_modules/b`, target: `${tree}/node_modules/.pnpm/b` },
      { checkout: main, link: `${main}/node_modules/b`, target: `${tree}/node_modules/.pnpm/b` },
      { checkout: main, link: `${main}/node_modules/c`, target: `${main}/node_modules/.pnpm/c` },
    ];
    expect(linksInto(`${tree}/node_modules`, links, tree, "linux").map((link) => link.link)).toEqual([`${main}/node_modules/b`]);
    expect(linksInto(`${ROOT}/app-wt`, links, null, "linux").map((link) => link.link)).toEqual([`${main}/node_modules/b`]);
  });

  it("finds node_modules two folders deep and in the packages of the workspace, and skips a nested checkout", () => {
    const fake = new Fake().repo("app");
    fake.add(`${main}/pnpm-workspace.yaml`, "file", OLD, "packages:\n  - \"packages/*\"\n  - 'apps/*/libs/*'\n  - '!**/test/**'\nonlyBuiltDependencies:\n  - esbuild\n");
    fake.add(`${main}/node_modules/.pnpm/a/index.js`);
    fake.add(`${main}/packages/one/node_modules/b/index.js`);
    fake.add(`${main}/apps/web/libs/ui/node_modules/c/index.js`);
    fake.link(`${main}/packages/two/node_modules`, `${ROOT}/elsewhere/node_modules`);
    fake.add(`${main}/nested/.git`, "file", OLD, "gitdir: x\n").add(`${main}/nested/node_modules/d.js`);
    fake.add(`${main}/a/b/c/node_modules/e.js`);
    expect(moduleFolders(main, fake).map((folder) => `${key(folder.path)} ${folder.kind}`).sort()).toEqual(
      [`${main}/apps/web/libs/ui/node_modules dir`, `${main}/node_modules dir`, `${main}/packages/one/node_modules dir`, `${main}/packages/two/node_modules link`].sort(),
    );
  });

  it("reads the links at the top of node_modules and in its scopes, and not in .pnpm or .bin", () => {
    const fake = new Fake().repo("app");
    fake.link(`${main}/node_modules/a`, "/t/a");
    fake.link(`${main}/node_modules/@s/b`, "/t/b");
    fake.link(`${main}/node_modules/.pnpm/x/node_modules/y`, "/t/y");
    fake.link(`${main}/node_modules/.bin/z`, "/t/z");
    fake.add(`${main}/node_modules/plain/index.js`);
    expect(moduleLinks(main, fake).map((link) => `${key(link.link)} ${link.target}`).sort()).toEqual([`${main}/node_modules/@s/b /t/b`, `${main}/node_modules/a /t/a`]);
  });

  it("refuses an install whose node_modules, or its .pnpm store, is a link into another checkout, and names the link", () => {
    const shared = make();
    shared.link(`${tree}/node_modules`, `${main}/node_modules`);
    const refused = slashes(installLinkRefusal(tree, shared, "linux"));
    expect(refused).toContain(`The folder ${tree}/node_modules is a link to ${main}/node_modules, in the checkout ${main}.`);
    expect(refused).toContain(`A delete of ${tree} breaks them.`);
    expect(refused).toMatch(/Remove only the link/);
    expect(slashes(installLinkRefusal(`${tree}/packages/a`, shared, "linux"))).toContain(`${tree}/node_modules is a link`);
    const store = make();
    store.add(`${tree}/node_modules/.modules.yaml`).link(`${tree}/node_modules/.pnpm`, `${main}/node_modules/.pnpm`);
    expect(slashes(installLinkRefusal(tree, store, "linux"))).toContain(`The folder ${tree}/node_modules/.pnpm is a link to`);
    const workspace = make();
    workspace.add(`${tree}/pnpm-workspace.yaml`, "file", OLD, "packages:\n  - packages/*\n").link(`${tree}/packages/a/node_modules`, `${main}/packages/a/node_modules`);
    expect(slashes(installLinkRefusal(tree, workspace, "linux"))).toContain(`${tree}/packages/a/node_modules is a link`);
    const unreadable = make();
    unreadable.link(`${tree}/node_modules`, null);
    expect(installLinkRefusal(tree, unreadable, "linux")).toMatch(/cannot read the link/);
  });

  it("lets an install go on when its node_modules are folders, or links into its own checkout or outside each checkout", () => {
    const fake = make();
    fake.add(`${main}/node_modules/.pnpm/a/index.js`);
    fake.link(`${tree}/node_modules`, `${tree}/.cache/node_modules`);
    fake.link(`${other}/node_modules`, "/r/cache/node_modules");
    expect(installLinkRefusal(main, fake, "linux")).toBeNull();
    expect(installLinkRefusal(tree, fake, "linux")).toBeNull();
    expect(installLinkRefusal(other, fake, "linux")).toBeNull();
    expect(installLinkRefusal("/r/elsewhere", fake, "linux")).toBeNull();
  });

  it("keeps the links of a checkout until a node_modules or scope folder changes, or the entry gets old", () => {
    const fake = make();
    fake.link(`${main}/node_modules/a`, "/t/a").link(`${main}/node_modules/@s/b`, "/t/b");
    let reads = 0;
    const read = fake.readLink.bind(fake);
    fake.readLink = (path: string): string | null => {
      reads += 1;
      return read(path);
    };
    let now = NOW;
    const cache = new LinkCache(fake, () => now, 1_000);
    expect(cache.cached(main)).toBeNull();
    expect(cache.links(main)).toHaveLength(2);
    expect(cache.links(main)).toHaveLength(2);
    expect(reads).toBe(2);
    (fake.nodes.get(key(`${main}/node_modules/@s`)) as { mtimeMs: number }).mtimeMs = FRESH;
    cache.links(main);
    expect(reads).toBe(4);
    (fake.nodes.get(key(`${main}/node_modules`)) as { mtimeMs: number }).mtimeMs = FRESH + 1;
    cache.links(main);
    expect(reads).toBe(6);
    now += 1_001;
    expect(cache.cached(main)).toBeNull();
    cache.links(main);
    expect(reads).toBe(8);
  });

  it("reads the target of a real junction or symbolic link, also when the target is gone", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-link-")));
    try {
      const target = join(base, "store", "pkg");
      mkdirSync(target, { recursive: true });
      const link = join(base, "pkg");
      symlinkSync(target, link, "junction");
      const runner = nodeRunner();
      expect(runner.entries(base)?.find((entry) => entry.name === "pkg")?.kind).toBe("link");
      expect(samePath(runner.readLink(link) ?? "", target)).toBe(true);
      rmSync(target, { recursive: true });
      expect(samePath(runner.readLink(link) ?? "", target)).toBe(true);
      expect(runner.readLink(base)).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("cleanWorktrees", () => {
  const build = (): Fake => {
    const fake = new Fake().repo("app", [
      { path: `${ROOT}/app-wt/done`, branch: "done" },
      { path: `${ROOT}/app-wt/busy`, branch: "busy" },
      { path: `${ROOT}/app-wt/dirty`, branch: "dirty" },
      { path: `${ROOT}/app-wt/gone1`, branch: "gone1", prunable: true },
      { path: `${ROOT}/app-wt/gone2`, branch: "gone2", prunable: true },
      { path: "/elsewhere/app-x", branch: "x" },
    ]);
    for (const name of ["done", "busy", "dirty"]) fake.add(`${ROOT}/app-wt/${name}/node_modules/x.js`);
    fake.add(`${ROOT}/app-wt/busy/notes.md`, "file", FRESH);
    fake.dirty.add(`${ROOT}/app-wt/dirty`);
    fake.add("/elsewhere/app-x/.git", "file", OLD, "gitdir: /r/git/app/.git/worktrees/app-x\n").add("/elsewhere/app-x/node_modules/y.js");
    fake.add(`${ROOT}/app-a13-packing/src/work.ts`).add(`${ROOT}/app-a13-packing/node_modules/z.js`);
    fake.add(`${ROOT}/app-wt/left/src/work.ts`).add(`${ROOT}/app-wt/left/node_modules/z.js`);
    return fake;
  };

  it("removes a removable tree, deletes only node_modules of a keep tree, prunes each main once, and leaves the rest", async () => {
    const fake = build();
    const scan = await scanWorktrees(options(fake));
    const result = await cleanWorktrees(scan, { runner: fake, dryRun: false, platform: "linux", pauseMs: 0 });
    expect(fake.exists(`${ROOT}/app-wt/done`)).toBe(false);
    expect(fake.exists(`${ROOT}/app-wt/dirty/src/a.ts`)).toBe(true);
    expect(fake.exists(`${ROOT}/app-wt/dirty/node_modules`)).toBe(false);
    expect(fake.exists(`${ROOT}/app-wt/busy/node_modules/x.js`)).toBe(true);
    expect(fake.exists("/elsewhere/app-x/node_modules/y.js")).toBe(true);
    expect(fake.order.filter((step) => step.startsWith("prune"))).toHaveLength(1);
    expect(result.actions.find((action) => action.path === "/elsewhere/app-x")?.action).toBe("skip");
    expect(fake.forced()).toBe(false);
  });

  it("keeps the node_modules of a locked tree, because a program can run from it (H234)", async () => {
    const fake = new Fake().repo("app", [{ path: `${ROOT}/app-releases/abc`, locked: true }]);
    fake.add(`${ROOT}/app-releases/abc/node_modules/x.js`);
    const scan = await scanWorktrees(options(fake));
    expect(scan.trees.find((tree) => tree.path === `${ROOT}/app-releases/abc`)?.state).toBe("keep");
    for (const dryRun of [true, false]) {
      const result = await cleanWorktrees(scan, { runner: fake, dryRun, platform: "linux", pauseMs: 0 });
      expect(result.actions.filter((action) => action.path === `${ROOT}/app-releases/abc`)).toEqual([]);
    }
    expect(fake.exists(`${ROOT}/app-releases/abc/node_modules/x.js`)).toBe(true);
  });

  it("never touches an orphan", async () => {
    const fake = build();
    const scan = await scanWorktrees(options(fake));
    expect(scan.orphans).toHaveLength(2);
    await cleanWorktrees(scan, { runner: fake, dryRun: false, platform: "linux", pauseMs: 0 });
    for (const orphan of [`${ROOT}/app-a13-packing`, `${ROOT}/app-wt/left`]) {
      expect(fake.exists(`${orphan}/src/work.ts`)).toBe(true);
      expect(fake.exists(`${orphan}/node_modules/z.js`)).toBe(true);
      expect(fake.removed.some((path) => path === key(orphan) || path.startsWith(`${key(orphan)}/`))).toBe(false);
    }
  });

  it("changes nothing in a dry run", async () => {
    const fake = build();
    const scan = await scanWorktrees(options(fake));
    const result = await cleanWorktrees(scan, { runner: fake, dryRun: true, platform: "linux" });
    expect(fake.removed).toEqual([]);
    expect(fake.order).toEqual([]);
    expect(result.actions.map((action) => action.action).sort()).toEqual(["node_modules", "prune", "remove", "skip"]);
  });
});

describe("the record of the removals of a cleanup", () => {
  const RECORD = "/home/u/.headroom/worktree-removals.json";
  const build = (): Fake => new Fake().repo("app", ["a", "b", "c"].map((name) => ({ path: `${ROOT}/app-wt/${name}`, branch: name })));
  const clean = async (fake: Fake, more: Partial<CleanOptions> = {}): Promise<CleanResult> =>
    cleanWorktrees(await scanWorktrees(options(fake)), { runner: fake, dryRun: false, platform: "linux", pauseMs: 0, record: RECORD, now: () => NOW, ...more });

  it("adds each removal when it ends, before the next tree, and keeps a removal in flight of another run", async () => {
    const fake = build();
    const other = { path: "/r/git/other-wt/x", main: "/r/git/other", at: "2026-12-01T00:00:00.000Z" };
    fake.writeText(RECORD, JSON.stringify([other]));
    const counts: number[] = [];
    const result = await clean(fake, { onAction: () => counts.push(endedRemovals(RECORD, fake).length) });
    expect(counts).toEqual([1, 2, 3]);
    expect(result.actions.map((action) => action.detail.includes("record"))).toEqual([false, false, false]);
    expect(endedRemovals(RECORD, fake).map(({ path, ok, endedAt }) => ({ path, ok, endedAt }))).toEqual(["a", "b", "c"].map((name) => ({ path: `${ROOT}/app-wt/${name}`, ok: true, endedAt: new Date(NOW).toISOString() })));
    expect(readRemovals(RECORD, fake)).toEqual([other]);
  });

  it("goes on when a write of the record fails, and the line of each removal names the failure", async () => {
    const fake = build();
    fake.writeText = () => {
      throw new Error("ENOSPC: no space left on device");
    };
    const result = await clean(fake);
    expect(result.actions.map(({ action, ok }) => ({ action, ok }))).toEqual(Array.from({ length: 3 }, () => ({ action: "remove", ok: true })));
    for (const action of result.actions) expect(action.detail).toContain(`Could not write the record ${RECORD}: ENOSPC: no space left on device`);
    expect(["a", "b", "c"].some((name) => fake.exists(`${ROOT}/app-wt/${name}`))).toBe(false);
  });

  it("writes no record in a dry run, and keeps the newest ended removals up to the limit", async () => {
    const fake = build();
    await clean(fake, { dryRun: true });
    expect(fake.writes).toEqual([]);
    const old = Array.from({ length: ENDED_REMOVALS_KEPT }, (_, index) => ({ path: `/old/${index}`, main: "/old", repo: "old", endedAt: "2026-11-01T00:00:00.000Z", ok: true }));
    fake.writeText(RECORD, JSON.stringify(old));
    await clean(fake);
    const kept = endedRemovals(RECORD, fake);
    expect(kept).toHaveLength(ENDED_REMOVALS_KEPT);
    expect([kept[0]?.path, kept.at(-1)?.path]).toEqual(["/old/3", `${ROOT}/app-wt/c`]);
  });
});

describe("cleanWorktrees in batches", () => {
  const trees = (count: number): Fake => {
    const fake = new Fake().repo(
      "app",
      Array.from({ length: count }, (_, index) => ({ path: `${ROOT}/app-wt/t${index}`, branch: `t${index}` })),
    );
    for (let index = 0; index < count; index++) fake.add(`${ROOT}/app-wt/t${index}/node_modules/x.js`);
    return fake;
  };
  const left = (fake: Fake, count: number): number => Array.from({ length: count }, (_, index) => `${ROOT}/app-wt/t${index}`).filter((path) => fake.exists(path)).length;

  it("changes at most max trees in a run, pauses between two trees, and the next runs take the rest", async () => {
    const fake = trees(5);
    const pauses: number[] = [];
    const sleep = async (ms: number): Promise<void> => void pauses.push(ms);
    const run = async () => cleanWorktrees(await scanWorktrees(options(fake)), { runner: fake, dryRun: false, platform: "linux", max: 2, pauseMs: 5000, sleep });
    const first = await run();
    expect(first.stopped).toBe("max");
    expect(first.remaining).toBe(3);
    expect(first.actions.filter((action) => action.action === "remove" && action.ok)).toHaveLength(2);
    expect(left(fake, 5)).toBe(3);
    expect(pauses).toEqual([5000]);
    expect((await run()).remaining).toBe(1);
    const last = await run();
    expect(last.stopped).toBeNull();
    expect(last.remaining).toBe(0);
    expect(left(fake, 5)).toBe(0);
    expect(fake.forced()).toBe(false);
  });

  it("stops before a tree when less memory than the floor is available, and changes nothing more", async () => {
    const fake = trees(4);
    const readings = [3000, 2500, 1500, 3000];
    const availableMb = (): number | null => readings.shift() ?? null;
    const result = await cleanWorktrees(await scanWorktrees(options(fake)), { runner: fake, dryRun: false, platform: "linux", minFreeMb: 2048, availableMb, pauseMs: 0 });
    expect(result.stopped).toBe("memory");
    expect(result.availableMb).toBe(1500);
    expect(result.remaining).toBe(2);
    expect(left(fake, 4)).toBe(2);
    expect(readings).toEqual([3000]);
  });

  it("changes nothing when the memory is under the floor at the start, and a dry run gives the whole plan", async () => {
    const fake = trees(3);
    const low = await cleanWorktrees(await scanWorktrees(options(fake)), { runner: fake, dryRun: false, platform: "linux", availableMb: () => 900, pauseMs: 0 });
    expect(low.stopped).toBe("memory");
    expect(low.remaining).toBe(3);
    expect(fake.removed).toEqual([]);
    expect(fake.order).toEqual([]);
    const plan = await cleanWorktrees(await scanWorktrees(options(fake)), { runner: fake, dryRun: true, platform: "linux", max: 1, availableMb: () => 900 });
    expect(plan.stopped).toBeNull();
    expect(plan.actions.filter((action) => action.action === "remove")).toHaveLength(3);
    expect(fake.removed).toEqual([]);
  });
});

describe("summarize, keepAlert and cleanDue", () => {
  it("counts each state of each repository, and alerts above 100 keep trees with the top repositories", async () => {
    const trees = Array.from({ length: 101 }, (_, index) => ({ path: `${ROOT}/${index % 2 === 0 ? "big" : "small"}-wt/t${index}`, branch: `t${index}` }));
    const fake = new Fake().repo("big", trees.filter((tree) => tree.path.includes("big-"))).repo("small", trees.filter((tree) => tree.path.includes("small-")));
    for (const tree of trees) fake.dirty.add(tree.path);
    const summary = summarize(await scanWorktrees(options(fake)));
    expect(summary.counts.keep).toBe(101);
    expect(summary.repos.map((row) => [row.repo, row.counts.keep])).toEqual([["big", 51], ["small", 50]]);
    expect(keepAlert(summary)?.message).toMatch(/^101 idle worktrees .* Most: big 51, small 50\./);
    expect(keepAlert({ ...summary, counts: { ...summary.counts, keep: 100 } })).toBeNull();
  });

  it("runs the cleanup each day, and after 1 hour on low free space", () => {
    expect(cleanDue(NOW, null, false)).toBe("daily");
    expect(cleanDue(NOW, NOW - WORKTREE_CLEAN_EVERY_MS, false)).toBe("daily");
    expect(cleanDue(NOW, NOW - 30 * 60_000, true)).toBeNull();
    expect(cleanDue(NOW, NOW - 61 * 60_000, true)).toBe("low-space");
    expect(cleanDue(NOW, NOW - 61 * 60_000, false)).toBeNull();
    expect(cleanDue(NOW, NOW - 5 * 60_000, false, true)).toBe("batch");
  });
});

describe("the git starts of a scan and a cleanup (h242)", () => {
  /** A main checkout with `removable` idle trees, each with a node_modules folder, and `active` trees with a new file. */
  const make = (removable: number, active: number): Fake => {
    const trees: Tree[] = [];
    for (let index = 0; index < removable; index++) trees.push({ path: `${ROOT}/app-wt/r${index}`, branch: `r${index}` });
    for (let index = 0; index < active; index++) trees.push({ path: `${ROOT}/app-wt/a${index}`, branch: `a${index}` });
    const fake = new Fake().repo("app", trees);
    for (let index = 0; index < removable; index++) fake.add(`${ROOT}/app-wt/r${index}/node_modules/x/index.js`);
    for (let index = 0; index < active; index++) fake.add(`${ROOT}/app-wt/a${index}/notes.md`, "file", FRESH);
    return fake;
  };

  it("starts at most 4 git commands for each main checkout and 4 for each removed tree, none for an active tree, and no fetch", async () => {
    const counts: number[] = [];
    for (const removable of [5, 20]) {
      const fake = make(removable, 10);
      const scan = await scanWorktrees(options(fake));
      const result = await cleanWorktrees(scan, { runner: fake, dryRun: false, platform: "linux", max: 1000, pauseMs: 0 });
      expect(result.actions.filter((action) => action.action === "remove" && action.ok)).toHaveLength(removable);
      expect(fake.gitCalls.some((call) => call.includes("fetch"))).toBe(false);
      expect(fake.gitCalls.filter((call) => call.some((arg) => arg.includes("/app-wt/a")))).toEqual([]);
      // The scan: 1 worktree list, 1 rev-list, and 1 git status for each idle tree. The cleanup: 1 worktree list and
      // 1 rev-list for the main checkout, then git status, git check-ignore and git worktree remove for each tree.
      expect(fake.gitCalls.length).toBeLessThanOrEqual(4 + 4 * removable);
      expect(fake.gitCalls.filter((call) => call.includes("rev-list"))).toHaveLength(2);
      expect(fake.gitCalls.filter((call) => call.includes("worktree") && call.includes("list"))).toHaveLength(2);
      counts.push(fake.gitCalls.length);
    }
    // Before h242: 1 + 2 for each tree in the scan, and 5 for each removed tree: 7 for each removed tree.
    expect(((counts[1] ?? 0) - (counts[0] ?? 0)) / 15).toBeLessThanOrEqual(4);
  });

  it("gives the same states and counts as one rev-list for each tree", async () => {
    const fake = make(3, 2);
    fake.unpushed.set(`${ROOT}/app-wt/r1`, 2);
    fake.unpushed.set(`${ROOT}/app-wt/a0`, 1);
    fake.dirty.add(`${ROOT}/app-wt/r2`);
    const scan = await scanWorktrees(options(fake));
    const byName = Object.fromEntries(scan.trees.map((tree) => [tree.path.split("/").pop(), [tree.state, tree.unpushed, tree.dirty]]));
    expect(byName).toEqual({
      r0: ["removable", 0, false],
      r1: ["keep", 2, false],
      r2: ["keep", 0, true],
      // An active tree gets no git status.
      a0: ["active", 1, null],
      a1: ["active", 0, null],
    });
    expect(scan.trees.find((tree) => tree.path.endsWith("a0"))?.reasons).toEqual(["1 commit that is not on a remote"]);
  });

  it("counts a tree with its own rev-list when its HEAD moved after the shared read", async () => {
    const fake = make(2, 0);
    const reads = sharedReads(fake, "linux");
    const main = `${ROOT}/app`;
    expect(await reads.unpushed(main, `${ROOT}/app-wt/r0`)).toBe(0);
    expect(fake.gitCalls.filter((call) => call.includes("--count"))).toHaveLength(0);
    // A new commit on the branch of r1 after the read: the shared count is old, so the tree gets its own count.
    fake.add(`${main}/.git/refs/heads/r1`, "file", OLD, "cnew\n");
    fake.unpushed.set(`${ROOT}/app-wt/r1`, 1);
    expect(await reads.unpushed(main, `${ROOT}/app-wt/r1`)).toBe(1);
    expect(fake.gitCalls.filter((call) => call.includes("--count"))).toHaveLength(1);
  });

  it("falls back to one rev-list for each tree when the rev-list of the main checkout fails", async () => {
    const fake = make(2, 0);
    const git = fake.git.bind(fake);
    fake.git = async (args) => (args.includes("--parents") ? (fake.gitCalls.push([...args]), { code: 128, stdout: "", stderr: "fatal: bad object" }) : git(args));
    fake.unpushed.set(`${ROOT}/app-wt/r1`, 4);
    const scan = await scanWorktrees(options(fake));
    expect(scan.trees.map((tree) => tree.unpushed)).toEqual([0, 4]);
    expect(fake.gitCalls.filter((call) => call.includes("--count"))).toHaveLength(2);
  });
});

describe("unpushedByHead (h242)", () => {
  it("counts the commits that each HEAD reaches, also through a merge, and each commit only one time", async () => {
    const fake = new Fake();
    fake.git = async (args) => {
      fake.gitCalls.push([...args]);
      // A merges X and Y. B is on Y. P is on a remote, so git does not give it.
      return { code: 0, stdout: "A M\nM X Y\nX P\nY P\nB Y\n", stderr: "" };
    };
    const counts = await unpushedByHead("/r/git/app", ["A", "B", "A", "P"], fake);
    expect(counts).toEqual(new Map([["A", 4], ["B", 2], ["P", 0]]));
    expect(fake.gitCalls).toEqual([["-C", "/r/git/app", "rev-list", "--parents", "A", "B", "P", "--not", "--remotes"]]);
  });

  it("names at most 100 commits in one git command", async () => {
    const fake = new Fake();
    fake.git = async (args) => (fake.gitCalls.push([...args]), { code: 0, stdout: "", stderr: "" });
    const heads = Array.from({ length: 250 }, (_, index) => `h${index}`);
    expect((await unpushedByHead("/r/git/app", heads, fake))?.size).toBe(250);
    // Each call: -C, the main checkout, rev-list, --parents, the commits, --not, --remotes.
    expect(fake.gitCalls.map((call) => call.length - 6)).toEqual([100, 100, 50]);
  });
});

describe("cleanOrphans", () => {
  const DAY = 86_400_000;
  const LATER = NOW + 7 * DAY;
  /** A main checkout `app` that tracks `build/tool.js`, and an orphan `app-old` with source and build output. */
  const make = (): Fake => {
    const fake = new Fake().repo("app");
    fake.add(`${ROOT}/app/build/tool.js`);
    for (const file of ["src/a.ts", "README.md", "node_modules/x/index.js", "packages/one/dist/index.js", "packages/one/src/b.ts", "coverage/lcov.info", "build/tool.js"]) fake.add(`${ROOT}/app-old/${file}`, "file", OLD);
    fake.add(`${ROOT}/app-old`, "dir", OLD);
    return fake;
  };
  const scanOf = (fake: Fake) => scanWorktrees({ ...options(fake), now: LATER });
  const run = async (fake: Fake, more: Partial<Parameters<typeof cleanOrphans>[1]> = {}) => cleanOrphans(await scanOf(fake), { runner: fake, dryRun: false, commandLines: [], platform: "linux", now: LATER, ...more });

  it("deletes only the build output and the dependencies, and keeps each source file and a build folder that git tracks", async () => {
    const fake = make();
    const result = await run(fake);
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({ action: "clean", ok: true });
    expect(result.actions[0]?.deleted.map(key)).toEqual([`${ROOT}/app-old/coverage`, `${ROOT}/app-old/node_modules`, `${ROOT}/app-old/packages/one/dist`]);
    for (const file of ["src/a.ts", "README.md", "packages/one/src/b.ts", "build/tool.js"]) expect(fake.exists(`${ROOT}/app-old/${file}`)).toBe(true);
    for (const folder of ["node_modules", "coverage", "packages/one/dist"]) expect(fake.exists(`${ROOT}/app-old/${folder}`)).toBe(false);
  });

  it("changes nothing in a dry run", async () => {
    const fake = make();
    const result = await run(fake, { dryRun: true });
    expect(result.actions[0]).toMatchObject({ action: "clean", ok: true, detail: "delete 3 build folders (dry run)" });
    expect(fake.removed).toEqual([]);
  });

  it("skips an orphan with a change 1 day ago", async () => {
    const fake = make();
    fake.add(`${ROOT}/app-old/notes.md`, "file", LATER - DAY);
    const result = await run(fake);
    expect(result.actions[0]).toMatchObject({ action: "skip", detail: "a change 1 day ago, less than 7 days." });
    expect(fake.exists(`${ROOT}/app-old/node_modules`)).toBe(true);
  });

  it("skips an orphan that a command line names, and each orphan when the command lines cannot be read", async () => {
    const fake = make();
    expect((await run(fake, { commandLines: [`node ${ROOT}/app-old/node_modules/vitest/vitest.mjs run`] })).actions[0]).toMatchObject({ action: "skip", detail: "the command line of a running process names the folder." });
    expect((await run(fake, { commandLines: null })).actions[0]?.action).toBe("skip");
    expect(fake.removed).toEqual([]);
    // A longer folder name is not the folder.
    expect((await run(fake, { commandLines: [`node ${ROOT}/app-older/x.js`] })).actions[0]?.action).toBe("clean");
  });

  it("changes at most max orphans in a run", async () => {
    const fake = make();
    for (const file of ["src/a.ts", "node_modules/x/index.js"]) fake.add(`${ROOT}/app-wt/left/${file}`, "file", OLD);
    fake.add(`${ROOT}/app-wt/left`, "dir", OLD);
    const result = await run(fake, { max: 1 });
    expect(result.actions.filter((action) => action.action === "clean")).toHaveLength(1);
    expect(result).toMatchObject({ stopped: "max", remaining: 1 });
  });

  it("deletes only node_modules when git cannot tell what the main checkout tracks", async () => {
    const fake = make();
    const git = fake.git.bind(fake);
    fake.git = async (args) => (args.includes("ls-files") ? { code: 128, stdout: "", stderr: "fatal" } : git(args));
    const result = await run(fake);
    expect(result.actions[0]?.deleted.map(key)).toEqual([`${ROOT}/app-old/node_modules`]);
    expect(fake.exists(`${ROOT}/app-old/coverage`)).toBe(true);
  });

  it("keeps a build folder that git in the main checkout does not ignore, because a branch can track it", async () => {
    const fake = make();
    fake.add(`${ROOT}/app-old/out/page.html`, "file", OLD);
    const result = await run(fake);
    expect(result.actions[0]?.deleted.map(key)).toEqual([`${ROOT}/app-old/coverage`, `${ROOT}/app-old/node_modules`, `${ROOT}/app-old/packages/one/dist`]);
    expect(fake.exists(`${ROOT}/app-old/out/page.html`)).toBe(true);
  });

  it("does not touch a folder of worktrees that looks like an orphan, or a checkout in an orphan", async () => {
    const fake = new Fake().repo("app", [{ path: `${ROOT}/app-wt2/live`, branch: "live" }]);
    fake.add(`${ROOT}/app-wt2/live/node_modules/x/index.js`, "file", OLD).add(`${ROOT}/app-wt2/live/dist/a.js`, "file", OLD);
    fake.add(`${ROOT}/app-wt2/notes.md`, "file", OLD).add(`${ROOT}/app-wt2`, "dir", OLD);
    const scan = await scanOf(fake);
    expect(scan.orphans.map((orphan) => key(orphan.path))).toEqual([`${ROOT}/app-wt2`]);
    const result = await cleanOrphans(scan, { runner: fake, dryRun: false, commandLines: [], platform: "linux", now: LATER });
    expect(result.actions[0]).toMatchObject({ action: "skip", detail: `it holds the worktree ${ROOT}/app-wt2/live.` });
    expect(fake.removed).toEqual([]);
    // The walk does not go into a folder with a .git entry, also when git does not list it.
    const other = new Fake();
    other.add(`${ROOT}/t/sub/.git`, "file", OLD, "gitdir: /elsewhere\n").add(`${ROOT}/t/sub/node_modules/x.js`).add(`${ROOT}/t/build/.git`, "dir").add(`${ROOT}/t/node_modules/y.js`);
    expect(findBuildOutputs(`${ROOT}/t`, other).map(key)).toEqual([`${ROOT}/t/node_modules`]);
  });

  it("finds a node_modules link as build output, and does not go into it", () => {
    const fake = new Fake();
    fake.link(`${ROOT}/t/node_modules`, "/elsewhere/store");
    fake.link(`${ROOT}/t/linked`, "/elsewhere/src");
    fake.add(`${ROOT}/t/src/dist/x.js`);
    expect(findBuildOutputs(`${ROOT}/t`, fake).map(key)).toEqual([`${ROOT}/t/node_modules`, `${ROOT}/t/src/dist`]);
  });

  it("namedByProcess compares Windows paths with no case and either slash", () => {
    expect(namedByProcess("D:\\git\\app-old", ['"C:\\node.exe" d:/GIT/app-old/x.js'], "win32")).toBe(true);
    expect(namedByProcess("D:\\git\\app-old", ["node D:\\git\\app-old"], "win32")).toBe(true);
    expect(namedByProcess("D:\\git\\app-old", ["node D:\\git\\app-older\\x.js"], "win32")).toBe(false);
    expect(namedByProcess("D:\\git\\app-old", ["node D:\\git\\app-old.bak\\x.js"], "win32")).toBe(false);
    // Each character that is not part of a folder name ends the path.
    expect(namedByProcess("D:\\git\\app-old", ["tool --dirs=D:\\git\\app-old;D:\\git\\b"], "win32")).toBe(true);
    expect(namedByProcess("/r/git/app-old", ["tool --dirs=/r/git/app-old,/r/git/b"], "linux")).toBe(true);
  });
});

/** The real git test needs git. It uses no global or system git settings. */
const hasGit = ((): boolean => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasGit)("a real git repository", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-wt-")));
  const empty = join(base, "empty.gitconfig");
  writeFileSync(empty, "");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  it("removes a clean tree with nested node_modules, and refuses a tree with changes", async () => {
    const root = join(base, "git");
    mkdirSync(root);
    git(base, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(base, "clone", "-q", join(base, "origin.git"), join(root, "app"));
    const app = join(root, "app");
    writeFileSync(join(app, ".gitignore"), "node_modules\n");
    writeFileSync(join(app, "a.txt"), "a\n");
    git(app, "add", ".");
    git(app, "commit", "-q", "-m", "first");
    git(app, "push", "-q", "origin", "HEAD:main");
    const clean = join(root, "app-wt", "clean");
    const dirty = join(root, "app-wt", "dirty");
    git(app, "worktree", "add", "-q", "-b", "clean", clean);
    git(app, "worktree", "add", "-q", "-b", "dirty", dirty);
    mkdirSync(join(clean, "packages", "one", "node_modules", "x"), { recursive: true });
    writeFileSync(join(clean, "packages", "one", "node_modules", "x", "index.js"), "");
    mkdirSync(join(clean, "node_modules"));
    writeFileSync(join(dirty, "a.txt"), "changed\n");
    const old = new Date(OLD);
    for (const path of [clean, dirty]) for (const name of ["a.txt", ".gitignore", ".git", "packages"]) if (existsSync(join(path, name))) utimesSync(join(path, name), old, old);
    const runner = nodeRunner({ env });
    const scan = await scanWorktrees({ roots: [root], runner, now: Date.now() + 2 * 86_400_000 });
    const states = Object.fromEntries(scan.trees.map((tree) => [pathKey(tree.path).split("/").pop(), tree.state]));
    expect(states).toEqual({ clean: "removable", dirty: "keep" });
    const context = { roots: [root], mains: scan.mains, runner, main: app };
    expect((await removeWorktree(dirty, { ...context, backup: false })).refused).toMatch(/changes that are not committed/);
    const result = await removeWorktree(clean, context);
    expect(result.ok).toBe(true);
    expect(existsSync(clean)).toBe(false);
    expect(existsSync(join(dirty, "a.txt"))).toBe(true);
    expect(git(app, "branch", "--list", "clean").trim()).toMatch(/clean/);
  });

  /** This function makes a repository "tools" in a new root, with a clean linked tree "half" and a record file. */
  const repoWithTree = (name: string): { root: string; app: string; tree: string; record: string } => {
    const root = join(base, name, "git");
    mkdirSync(root, { recursive: true });
    git(base, "init", "-q", "--bare", "-b", "main", join(name, "origin.git"));
    git(base, "clone", "-q", join(base, name, "origin.git"), join(root, "tools"));
    const app = join(root, "tools");
    writeFileSync(join(app, ".gitignore"), "node_modules\n");
    mkdirSync(join(app, "packages", "one", "src"), { recursive: true });
    writeFileSync(join(app, "packages", "one", "src", "b.ts"), "");
    writeFileSync(join(app, "a.txt"), "a\n");
    git(app, "add", ".");
    git(app, "commit", "-q", "-m", "first");
    git(app, "push", "-q", "origin", "HEAD:main");
    const tree = join(root, "tools-wt", "half");
    git(app, "worktree", "add", "-q", "-b", "half", tree);
    return { root, app, tree, record: join(base, name, "removals.json") };
  };

  /** This function makes a guard folder outside the tree, and gives its files. */
  const guardFolder = (path: string): string[] => {
    const files = [join(path, "a.txt"), join(path, "deep", "b.txt")];
    mkdirSync(join(path, "deep"), { recursive: true });
    for (const file of files) writeFileSync(file, "guard\n");
    return files;
  };

  it("removes a tree that git lists by a path through a link, when it gets the real path (H257)", async () => {
    const { root, app, tree } = repoWithTree("linked");
    const link = join(base, "linked", "via");
    symlinkSync(root, link, "junction");
    // git keeps the path that a tree was added with: a tree added through a link is listed by the link path.
    // git writes forward slashes on Windows too, and it cuts only `/.git` from the end of the path.
    writeFileSync(join(app, ".git", "worktrees", "half", "gitdir"), `${join(link, "tools-wt", "half", ".git").replaceAll("\\", "/")}\n`);
    expect(git(app, "worktree", "list", "--porcelain").split(/\r?\n/).map((line) => pathKey(line))).toContain(pathKey(`worktree ${join(link, "tools-wt", "half")}`));
    const runner = nodeRunner({ env });
    const result = await removeWorktree(realpathSync(tree), { roots: [root], mains: [app], runner, main: app, record: join(base, "linked", "removals.json") });
    expect(result.refused).toBeNull();
    expect(result.ok).toBe(true);
    expect(existsSync(tree)).toBe(false);
    expect(git(app, "worktree", "list", "--porcelain")).not.toMatch(/half/);
  });

  it("deletes a tree links first, and keeps each file of a folder that a junction in the tree points to (H235)", () => {
    const tree = join(base, "links", "tree");
    mkdirSync(join(tree, "packages", "one"), { recursive: true });
    const files = guardFolder(join(base, "links", "guard"));
    symlinkSync(join(base, "links", "guard"), join(tree, "node_modules"), "junction");
    symlinkSync(join(base, "links", "guard", "deep"), join(tree, "packages", "one", "node_modules"), "junction");
    writeFileSync(join(tree, "packages", "one", "c.ts"), "");
    removeLinksFirst(tree);
    expect(existsSync(tree)).toBe(false);
    expect(files.every((file) => existsSync(file))).toBe(true);
    expect(() => removeLinksFirst(tree)).not.toThrow();
  });

  it("finishes in a second run a tree with junctions to a guard folder, and keeps each guard file and the branch (H235)", async () => {
    const { root, app, tree, record } = repoWithTree("finish");
    const files = guardFolder(join(base, "finish", "guard"));
    symlinkSync(join(base, "finish", "guard"), join(tree, "node_modules"), "junction");
    symlinkSync(join(base, "finish", "guard", "deep"), join(tree, "packages", "one", "node_modules"), "junction");
    const real = nodeRunner({ env });
    // The delete of the rest fails at each try of the first run: its first try and the 3 tries after the waits.
    let fails = 1 + DELETE_RETRY_MS.length;
    const first: WorktreeRunner = {
      ...real,
      git: async (args) => {
        if (!args.includes("remove")) return real.git(args);
        rmSync(join(app, ".git", "worktrees", "half"), { recursive: true });
        return { code: 255, stdout: "", stderr: `error: failed to delete '${tree}': Directory not empty` };
      },
      removeTree: (path) => {
        if (fails > 0) {
          fails -= 1;
          throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}'`), { code: "EBUSY" });
        }
        real.removeTree(path);
      },
    };
    const before = await removeWorktree(tree, { roots: [root], mains: [app], runner: first, main: app, record, sleep: async () => {} });
    expect(before).toMatchObject({ ok: false, refused: null });
    expect(git(app, "worktree", "list", "--porcelain")).not.toMatch(/half/);
    expect(readRemovals(record, real).map((entry) => pathKey(entry.path))).toEqual([pathKey(tree)]);
    const result = await removeWorktree(tree, { roots: [root], mains: [app], runner: real, main: app, record });
    expect(result).toMatchObject({ ok: true, refused: null });
    expect(result.steps.join(" ")).toMatch(/stopped partway/);
    expect(existsSync(tree)).toBe(false);
    expect(files.every((file) => existsSync(file))).toBe(true);
    expect(readRemovals(record, real)).toEqual([]);
    expect(git(app, "branch", "--list", "half").trim()).toMatch(/half/);
  });

  it.skipIf(process.platform !== "win32")(
    "names the cause when a child process has its working folder in the tree or at its top, and a second run finishes (H235)",
    { timeout: 120_000 },
    async () => {
      for (const where of [join("packages", "one"), "."]) {
        const { root, app, tree, record } = repoWithTree(where === "." ? "busy-top" : "busy-inner");
        const runner = nodeRunner({ env });
        const context = { roots: [root], mains: [app], runner, main: app, record };
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: join(tree, where), stdio: "ignore", windowsHide: true });
        const exited = once(child, "exit");
        try {
          await once(child, "spawn");
          const result = await removeWorktree(tree, context);
          expect(result).toMatchObject({ ok: false, refused: null });
          const text = result.steps.join(" ");
          expect(text).toMatch(/\((EBUSY|EPERM)\)/);
          expect(text).toMatch(/a process has its working folder in the tree/);
          expect(text).toMatch(/start headroom worktree remove .* again from the main checkout/);
          expect(text).toMatch(/A retry cannot end this lock/);
          expect(existsSync(tree)).toBe(true);
          expect(readRemovals(record, runner)).toHaveLength(1);
        } finally {
          child.kill();
          await exited;
        }
        const again = await removeWorktree(tree, context);
        expect(again).toMatchObject({ ok: true, refused: null });
        expect(existsSync(tree)).toBe(false);
        expect(readRemovals(record, runner)).toEqual([]);
      }
    },
  );

  it("counts the commits on no remote of each tree with one rev-list for the main checkout (h242)", async () => {
    const { root, app, tree } = repoWithTree("ahead");
    writeFileSync(join(tree, "a.txt"), "one\n");
    git(tree, "commit", "-q", "-am", "one");
    writeFileSync(join(tree, "a.txt"), "two\n");
    git(tree, "commit", "-q", "-am", "two");
    const scan = await scanWorktrees({ roots: [root], runner: nodeRunner({ env }), now: Date.now() + 2 * 86_400_000 });
    expect(scan.trees.map((each) => [pathKey(each.path), each.unpushed, each.state])).toEqual([[pathKey(tree), 2, "keep"]]);
    expect(scan.mains.map((main) => pathKey(main))).toEqual([pathKey(app)]);
  });

  it("the gate of clean --orphans: deletes node_modules and dist of an idle orphan, unlinks a junction, and keeps the source and the target", async () => {
    const { root, app } = repoWithTree("orphans");
    mkdirSync(join(app, "build"));
    writeFileSync(join(app, "build", "tool.js"), "");
    // The main checkout ignores dist, so dist is build output. It tracks build, so build is source.
    writeFileSync(join(app, ".gitignore"), "node_modules\ndist/\n");
    git(app, "add", ".");
    git(app, "commit", "-q", "-m", "build tool");
    const files = guardFolder(join(base, "orphans", "guard"));
    const orphan = join(root, "tools-old");
    const fresh = join(root, "tools-fresh");
    for (const folder of [orphan, fresh]) {
      mkdirSync(join(folder, "src"), { recursive: true });
      writeFileSync(join(folder, "src", "a.ts"), "export {};\n");
      mkdirSync(join(folder, "node_modules", ".pnpm"), { recursive: true });
      writeFileSync(join(folder, "node_modules", ".pnpm", "x.js"), "");
      mkdirSync(join(folder, "dist"));
      writeFileSync(join(folder, "dist", "a.js"), "");
      mkdirSync(join(folder, "build"));
      writeFileSync(join(folder, "build", "tool.js"), "");
    }
    // A junction in node_modules points to a guard folder outside the orphan. A platform with no links skips it.
    let linked = true;
    try {
      symlinkSync(join(base, "orphans", "guard"), join(orphan, "node_modules", "guard"), "junction");
    } catch {
      linked = false;
    }
    const now = Date.now();
    const set = (folder: string, at: number): void => {
      for (const name of ["src", "node_modules", "dist", "build"]) utimesSync(join(folder, name), new Date(at), new Date(at));
      utimesSync(folder, new Date(at), new Date(at));
    };
    set(orphan, now - 10 * 86_400_000);
    set(fresh, now - 86_400_000);
    const runner = nodeRunner({ env });
    const scan = await scanWorktrees({ roots: [root], runner, now });
    expect(scan.orphans.map((each) => pathKey(each.path)).sort()).toEqual([pathKey(fresh), pathKey(orphan)]);
    const result = await cleanOrphans(scan, { runner, dryRun: false, commandLines: [], now });
    const byPath = new Map(result.actions.map((action) => [pathKey(action.path), action]));
    expect(byPath.get(pathKey(orphan))).toMatchObject({ action: "clean", ok: true });
    expect(byPath.get(pathKey(fresh))).toMatchObject({ action: "skip", detail: "a change 1 day ago, less than 7 days." });
    expect(existsSync(join(orphan, "node_modules"))).toBe(false);
    expect(existsSync(join(orphan, "dist"))).toBe(false);
    expect(existsSync(join(orphan, "src", "a.ts"))).toBe(true);
    // The main checkout tracks build/tool.js, so build is source.
    expect(existsSync(join(orphan, "build", "tool.js"))).toBe(true);
    for (const name of ["src/a.ts", "node_modules/.pnpm/x.js", "dist/a.js"]) expect(existsSync(join(fresh, name))).toBe(true);
    if (linked) expect(files.every((file) => existsSync(file))).toBe(true);
  });
});

describe("trimEndSlashes", () => {
  it("removes the slashes and backslashes at the end, and keeps the others", () => {
    expect(trimEndSlashes("a/b//")).toBe("a/b");
    expect(trimEndSlashes(String.raw`C:\x\y\/\ `.trimEnd())).toBe(String.raw`C:\x\y`);
    expect(trimEndSlashes("a//b")).toBe("a//b");
    expect(trimEndSlashes("///")).toBe("");
    expect(trimEndSlashes("")).toBe("");
  });

  it("gives the same key as before for a path with a slash at the end", () => {
    expect(pathKey(String.raw`D:\git\x\ `.trimEnd(), "win32")).toBe("d:/git/x");
    expect(pathKey("/home/x//", "linux")).toBe("/home/x");
  });

  // CodeQL js/polynomial-redos: the expression `/[\\/]+$/` takes a time of the square of the length on this input.
  it("ends on many slashes that are not at the end", () => {
    const path = `${"/".repeat(200_000)}x`;
    expect(trimEndSlashes(path)).toBe(path);
  });
});

describe("the processes that use a tree (H262)", () => {
  const tree = "D:/git/app-wt/t";
  const facts = (pid: number, ppid: number, image: string | null, command: string | null) => ({ pid, ppid, image, command, owner: "tests" });

  it("finds a process by its program or its command line, and skips this process and its parents", () => {
    const processes = [
      facts(10, 1, "C:/Windows/explorer.exe", "explorer.exe"),
      facts(20, 10, "C:/node/node.exe", String.raw`node D:\git\app-wt\t\held\hold.cjs --secret`),
      facts(30, 20, "D:/git/app-wt/t/node_modules/.bin/tool.exe", null),
      facts(40, 41, "C:/node/node.exe", "node D:/git/app-wt/t/x.js"),
      facts(41, 1, "C:/bash.exe", "bash -c \"cd D:/git/app-wt/t\""),
      facts(50, 1, "C:/node/node.exe", "node D:/git/app-wt/two/x.js"),
    ];
    expect(treeProcesses(tree, processes, 40, "win32")).toEqual([
      { pid: 20, image: "C:/node/node.exe", owner: "tests", imageInTree: false },
      { pid: 30, image: "D:/git/app-wt/t/node_modules/.bin/tool.exe", owner: "tests", imageInTree: true },
    ]);
  });

  it("gives the pid, the owner and the program, and never the command line", () => {
    const steps = treeProcessSteps([
      { pid: 20, image: "C:/node/node.exe", owner: "tests", imageInTree: false },
      { pid: 30, image: null, owner: "tests", imageInTree: false },
    ]);
    expect(steps).toEqual([
      "Process 20 (owner tests) uses the tree: its command line names the tree. Its program is C:/node/node.exe.",
      "Process 30 (owner tests) uses the tree: its command line names the tree. Its program is a program that headroom cannot read.",
    ]);
    expect(treeProcessSteps([])[0]).toMatch(/No live process/);
    expect(treeProcessSteps(null)[0]).toMatch(/could not read the list of the processes/);
  });
});

describe("the scan with a limit of candidates (H263)", () => {
  const many = (count: number): Fake => new Fake().repo("app", Array.from({ length: count }, (_, index) => ({ path: `${ROOT}/app-wt/t${index}`, branch: `t${index}` })));
  const run = async (fake: Fake, max?: number): Promise<{ scan: WorktreeScan; result: CleanResult; starts: number }> => {
    const scan = await scanWorktrees({ ...options(fake), ...(max === undefined ? {} : { maxCandidates: max }) });
    const result = await cleanWorktrees(scan, { runner: fake, dryRun: true, platform: "linux", ...(max === undefined ? {} : { max }) });
    return { scan, result, starts: fake.gitCalls.length };
  };

  it("starts at most 5 times the git commands of one tree and the list call for 200 trees with a limit of 5", async () => {
    const one = await run(many(1), 5);
    const five = await run(many(200), 5);
    expect(one.starts).toBeGreaterThan(0);
    expect(five.starts).toBeLessThanOrEqual(5 * one.starts + 1);
    expect(five.scan).toMatchObject({ unread: true, orphans: [] });
    expect(five.scan.trees).toHaveLength(5);
    expect(five.result).toMatchObject({ unread: true, stopped: "max" });
    expect(five.result.actions.filter((action) => action.action === "remove")).toHaveLength(5);
  });

  it("reads each tree with no limit, and with a limit that the trees do not reach", async () => {
    for (const max of [undefined, 9]) {
      const { scan, result } = await run(many(8), max);
      expect(scan.trees).toHaveLength(8);
      expect(scan.unread).toBeUndefined();
      expect(result).toMatchObject({ stopped: null, remaining: 0 });
    }
    // The limit is the count of the trees, so no tree stays unread.
    expect((await run(many(8), 8)).scan.unread).toBeUndefined();
  });

  it("goes on past the active trees to the next main checkout, and counts no active tree as a candidate", async () => {
    const fake = new Fake().repo("app", [{ path: `${ROOT}/app-wt/busy`, branch: "busy" }]).repo("lib", [{ path: `${ROOT}/lib-wt/a`, branch: "a" }, { path: `${ROOT}/lib-wt/b`, branch: "b" }]);
    fake.add(`${ROOT}/app-wt/busy/notes.md`, "file", FRESH);
    const { scan } = await run(fake, 1);
    expect(scan.trees.map((tree) => [tree.repo, tree.state])).toEqual([["app", "active"], ["lib", "removable"]]);
    expect(scan.unread).toBe(true);
  });
});
