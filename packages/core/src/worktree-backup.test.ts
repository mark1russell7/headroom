import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  backupChoice,
  backupStamp,
  backupTargets,
  githubRepoOf,
  jobName,
  looksSecret,
  pushVerdict,
  refPart,
  remoteRefCommit,
  type BackupTarget,
  type RepoVisibility,
} from "./worktree-backup.ts";
import { cleanWorktrees, endedRemovals, nodeRunner, pathKey, readRemovals, removeWorktree, scanWorktrees, type CleanOptions, type CleanResult, type GitResult, type WorktreeRunner } from "./worktrees.ts";

const STAMP_AT = Date.UTC(2026, 11, 2, 9, 35, 0, 123);
const REF: BackupTarget = { ref: "refs/backup/wt-removal/feat-x/20261202T093500Z", fallback: false };
const BRANCH: BackupTarget = { ref: "refs/heads/backup/wt-removal/feat-x-20261202T093500Z", fallback: true };
const result = (code: number, stdout: string, stderr = ""): GitResult => ({ code, stdout, stderr });

describe("the names of a backup", () => {
  it("gives a UTC stamp with no separators", () => {
    expect(backupStamp(STAMP_AT)).toBe("20261202T093500Z");
  });

  it("makes one safe ref part of a branch, also of a detached HEAD", () => {
    expect(refPart("feat/x")).toBe("feat-x");
    expect(refPart("a..b")).toBe("a.b");
    expect(refPart(".hidden.lock")).toBe("hidden");
    expect(refPart("we ird~^:?*[name]")).toBe("we-ird-name");
    expect(refPart("///")).toBe("tree");
    expect(refPart("x".repeat(500))).toHaveLength(80);
    expect(jobName("feat/x", "/r/git/app-wt/t")).toBe("feat-x");
    expect(jobName(null, "/r/git/app-wt/t 1/")).toBe("detached-t-1");
  });

  it("gives the backup ref first and the fallback branch second", () => {
    expect(backupTargets("feat-x", "20261202T093500Z")).toEqual([REF, BRANCH]);
    expect(git(["check-ref-format", REF.ref]).code).toBe(0);
    expect(git(["check-ref-format", BRANCH.ref]).code).toBe(0);
  });
});

describe("pushVerdict and backupChoice", () => {
  const line = (flag: string, summary: string, ref = REF.ref): string => `To /r/origin.git\n${flag}\tabc:${ref}\t${summary}\nDone\n`;

  it("reads a new ref, a refusal of the name space, a ref that exists and a push that failed", () => {
    expect(pushVerdict(result(0, line("*", "[new reference]")), REF.ref)).toEqual({ kind: "created" });
    expect(pushVerdict(result(1, line("!", "[remote rejected] (pre-receive hook declined)")), REF.ref)).toMatchObject({ kind: "refused" });
    expect(pushVerdict(result(1, line("!", "[remote rejected] (deny updating a hidden ref)")), REF.ref)).toMatchObject({ kind: "refused" });
    expect(pushVerdict(result(1, line("!", "[remote rejected] (failed to lock)")), REF.ref)).toMatchObject({ kind: "exists" });
    expect(pushVerdict(result(1, line("!", "[rejected] (already exists)")), REF.ref)).toMatchObject({ kind: "exists" });
    // A ref that existed and moved forward. The check before the push prevents it, and the verdict is not a success.
    expect(pushVerdict(result(0, line(" ", "abc..def")), REF.ref)).toMatchObject({ kind: "exists" });
    expect(pushVerdict(result(128, "", "fatal: could not read from remote repository.\n"), REF.ref)).toEqual({ kind: "failed", detail: "fatal: could not read from remote repository." });
    // A line of another ref does not count.
    expect(pushVerdict(result(0, line("*", "[new reference]", "refs/heads/other")), REF.ref)).toMatchObject({ kind: "failed" });
  });

  it("goes to the fallback branch only when the remote refuses the name space of the backup refs", () => {
    expect(backupChoice({ kind: "created" }, REF)).toBe("verify");
    expect(backupChoice({ kind: "created" }, BRANCH)).toBe("verify");
    expect(backupChoice({ kind: "refused", detail: "x" }, REF)).toBe("fallback");
    expect(backupChoice({ kind: "refused", detail: "x" }, BRANCH)).toBe("stop");
    expect(backupChoice({ kind: "exists", detail: "x" }, REF)).toBe("stop");
    expect(backupChoice({ kind: "failed", detail: "x" }, REF)).toBe("stop");
  });

  it("reads the commit of one ref from git ls-remote", () => {
    expect(remoteRefCommit(`abc\t${REF.ref}\r\ndef\trefs/heads/main\n`, REF.ref)).toBe("abc");
    expect(remoteRefCommit(`abc\t${REF.ref}/more\n`, REF.ref)).toBeNull();
    expect(remoteRefCommit("", REF.ref)).toBeNull();
  });
});

describe("the secret check", () => {
  it("finds the file names that look like a secret, and skips templates and public keys", () => {
    for (const name of [".env", "app/.env.local", "prod.env", "certs/server.pem", "tls.KEY", "id_rsa", "home/.ssh/id_ed25519", "credentials.json", "config/secrets.yaml", ".npmrc", "infra/main.tfvars", "service-account-prod.json"]) {
      expect(looksSecret(name), name).toBe(true);
    }
    for (const name of [".env.example", "app/.env.sample", "id_rsa.pub", "src/keys.ts", "README.md", "environment.ts", "secretary.txt"]) {
      expect(looksSecret(name), name).toBe(false);
    }
  });

  it("reads the owner and the name of a GitHub remote, and nothing of another host", () => {
    expect(githubRepoOf("https://github.com/mark/app.git")).toEqual({ owner: "mark", name: "app" });
    expect(githubRepoOf("https://token@github.com/mark/app/")).toEqual({ owner: "mark", name: "app" });
    expect(githubRepoOf("git@github.com:mark/app.git")).toEqual({ owner: "mark", name: "app" });
    expect(githubRepoOf("ssh://git@github.com:22/mark/app")).toEqual({ owner: "mark", name: "app" });
    expect(githubRepoOf("https://gitlab.com/mark/app.git")).toBeNull();
    expect(githubRepoOf("D:/git/origin.git")).toBeNull();
    expect(githubRepoOf("https://github.com/mark")).toBeNull();
  });
});

/** The real git tests need git. They use no global or system git settings. */
const hasGit = ((): boolean => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const base = hasGit ? realpathSync(mkdtempSync(join(tmpdir(), "headroom-backup-"))) : "";
const empty = join(base, "empty.gitconfig");
if (hasGit) writeFileSync(empty, "");
const env = { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };

/** This function runs git with no throw, and gives its result. */
function git(args: string[], cwd: string = process.cwd()): GitResult {
  try {
    return { code: 0, stdout: execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), stderr: "" };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return { code: failed.status ?? -1, stdout: String(failed.stdout ?? ""), stderr: String(failed.stderr ?? "") };
  }
}

// Each test starts about 30 git processes. On Windows a git process takes 50 to 200 ms, so the default limit of 5 s is too short.
describe.skipIf(!hasGit)("a backup before a removal, with real git", { timeout: 60_000 }, () => {
  afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  /** This function runs git and gives its output. It throws when git fails. */
  const run = (cwd: string, ...args: string[]): string => {
    const done = git(args, cwd);
    if (done.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${done.stderr}`);
    return done.stdout;
  };

  /**
   * This function makes a bare remote, a clone with one pushed commit on main, and a linked worktree on the branch
   * `feat/x`. It gives the paths.
   */
  const setup = (name: string): { root: string; origin: string; app: string; tree: string; gitDir: string } => {
    const folder = join(base, name);
    const root = join(folder, "git");
    mkdirSync(root, { recursive: true });
    const origin = join(folder, "origin.git");
    run(folder, "init", "-q", "--bare", "-b", "main", origin);
    const app = join(root, "app");
    run(folder, "clone", "-q", origin, app);
    writeFileSync(join(app, ".gitignore"), "node_modules\n*.log\n");
    writeFileSync(join(app, "a.txt"), "a\n");
    run(app, "add", ".");
    run(app, "commit", "-q", "-m", "first");
    run(app, "push", "-q", "origin", "HEAD:main");
    const tree = join(root, "app-wt", "x");
    run(app, "worktree", "add", "-q", "-b", "feat/x", tree);
    return { root, origin, app, tree, gitDir: join(app, ".git", "worktrees", "x") };
  };

  /** This function gives the refs of the bare remote, with their commits. */
  const remoteRefs = (origin: string): Record<string, string> =>
    Object.fromEntries(
      run(origin, "for-each-ref", "--format=%(refname) %(objectname)")
        .trim()
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.split(" ") as [string, string]),
    );

  /** This function gives a runner that records each git call, with a visibility and an optional change of the git results. */
  const recording = (visibility: RepoVisibility, change?: (args: readonly string[], real: GitResult) => GitResult): WorktreeRunner & { calls: string[][] } => {
    const real = nodeRunner({ env });
    const calls: string[][] = [];
    return Object.assign(Object.create(null) as object, real, {
      calls,
      visibility: async () => visibility,
      git: async (args: readonly string[], options?: Parameters<WorktreeRunner["git"]>[1]) => {
        calls.push([...args]);
        const done = await real.git(args, options);
        return change === undefined ? done : change(args, done);
      },
    }) as WorktreeRunner & { calls: string[][] };
  };

  const remove = (paths: { root: string; app: string; tree: string }, runner: WorktreeRunner) =>
    removeWorktree(paths.tree, { roots: [paths.root], mains: [paths.app], runner, main: paths.app, now: STAMP_AT });

  const forced = (calls: readonly string[][]): boolean => calls.some((call) => call.includes("push") && (call.includes("--force") || call.includes("-f") || call.some((arg) => arg.startsWith("+") || arg.startsWith("--force"))));

  it("the gate: pushes a commit on no remote, a changed file and an untracked file, not an ignored file, then removes the tree", async () => {
    const paths = setup("gate");
    const { origin, tree, app } = paths;
    // (a) a commit that is on no remote.
    writeFileSync(join(tree, "feature.txt"), "feature\n");
    run(tree, "add", "feature.txt");
    run(tree, "commit", "-q", "-m", "feature commit");
    const head = run(tree, "rev-parse", "HEAD").trim();
    // (b) a changed tracked file, (c) an untracked file, (d) an ignored file, and an ignored node_modules.
    writeFileSync(join(tree, "a.txt"), "changed\n");
    writeFileSync(join(tree, "new.txt"), "untracked\n");
    writeFileSync(join(tree, "debug.log"), "ignored\n");
    mkdirSync(join(tree, "node_modules", "x"), { recursive: true });
    writeFileSync(join(tree, "node_modules", "x", "index.js"), "");
    const mainBefore = remoteRefs(origin)["refs/heads/main"];
    const runner = recording("public");

    const outcome = await remove(paths, runner);

    const ref = "refs/backup/wt-removal/feat-x/20261202T093500Z";
    expect(outcome).toMatchObject({ ok: true, refused: null, backup: { remote: "origin", ref, head, fallback: false } });
    expect(existsSync(tree)).toBe(false);
    // Each fact below comes from the bare remote alone.
    const refs = remoteRefs(origin);
    expect(Object.keys(refs).sort()).toEqual([ref, "refs/heads/main"]);
    expect(refs["refs/heads/main"]).toBe(mainBefore);
    expect(refs[ref]).toBe(outcome.backup?.commit);
    expect(run(origin, "show", `${ref}:feature.txt`)).toBe("feature\n");
    expect(run(origin, "show", `${ref}:a.txt`)).toBe("changed\n");
    expect(run(origin, "show", `${ref}:new.txt`)).toBe("untracked\n");
    const files = run(origin, "ls-tree", "-r", "--name-only", ref).trim().split("\n");
    expect(files.sort()).toEqual([".gitignore", "a.txt", "feature.txt", "new.txt"]);
    expect(run(origin, "rev-parse", `${ref}^`).trim()).toBe(head);
    expect(run(origin, "log", "--format=%s", ref).trim().split("\n")).toEqual(["headroom: snapshot of the changes of x before its removal", "feature commit", "first"]);
    // No push used a force, and the local branch stays.
    expect(forced(runner.calls)).toBe(false);
    expect(run(app, "branch", "--list", "feat/x").trim()).toMatch(/feat\/x/);
  });

  it("keeps the record of each removal of a cleanup that stops after its second tree, each with its backup ref", async () => {
    const paths = setup("cancel");
    const trees = [paths.tree, ...["y", "z"].map((name) => join(paths.root, "app-wt", name))];
    for (const [index, tree] of trees.entries()) {
      if (index > 0) run(paths.app, "worktree", "add", "-q", "-b", `feat/${index}`, tree);
      writeFileSync(join(tree, "new.txt"), `work of tree ${index}\n`);
    }
    const runner = recording("public");
    const record = join(paths.root, "..", "home", "removals.json");
    const scan = await scanWorktrees({ roots: [paths.root], runner, idleMs: 0, now: Date.now() + 60_000 });
    expect(scan.trees.map((tree) => tree.state)).toEqual(["keep", "keep", "keep"]);
    // The cancel comes in the pause after the second tree.
    let pauses = 0;
    const sleep = async (): Promise<void> => {
      pauses += 1;
      if (pauses === 2) throw new Error("cancelled");
    };
    const clean = (options: Partial<CleanOptions>): Promise<CleanResult> => cleanWorktrees(scan, { runner, dryRun: false, minFreeMb: 0, record, now: () => STAMP_AT, ...options });
    await expect(clean({ sleep })).rejects.toThrow("cancelled");
    const ended = endedRemovals(record, runner);
    const refs = remoteRefs(paths.origin);
    expect(ended).toHaveLength(2);
    for (const entry of ended) {
      expect(entry).toMatchObject({ main: paths.app, repo: "app", endedAt: new Date(STAMP_AT).toISOString(), ok: true, backup: { remote: "origin", ref: expect.stringMatching(/^refs\/backup\/wt-removal\//) } });
      expect(refs[entry.backup?.ref ?? ""]).toBe(entry.backup?.commit);
      expect(existsSync(entry.path)).toBe(false);
    }
    expect(trees.filter((tree) => existsSync(tree))).toHaveLength(1);
    // The record has no removal in flight, so an ended removal gives no later tree at its path a way past the checks.
    expect(readRemovals(record, runner)).toEqual([]);
    // The next run adds its removal to the same record.
    const rest = await cleanWorktrees(await scanWorktrees({ roots: [paths.root], runner, idleMs: 0, now: Date.now() + 60_000 }), { runner, dryRun: false, minFreeMb: 0, record, pauseMs: 0 });
    expect(rest.actions.map((action) => action.action)).toEqual(["remove"]);
    // git gives forward slashes on Windows, so the two sides compare as keys.
    expect(endedRemovals(record, runner).map((entry) => pathKey(entry.path)).sort()).toEqual(trees.map((tree) => pathKey(tree)).sort());
  });

  it("pushes the commits of a tree with no changes as they are, and removes it with no --force", async () => {
    const paths = setup("ahead");
    writeFileSync(join(paths.tree, "b.txt"), "b\n");
    run(paths.tree, "add", "b.txt");
    run(paths.tree, "commit", "-q", "-m", "b");
    const head = run(paths.tree, "rev-parse", "HEAD").trim();
    const runner = recording("unknown");
    const outcome = await remove(paths, runner);
    expect(outcome).toMatchObject({ ok: true, backup: { commit: head, head, snapshot: null } });
    expect(remoteRefs(paths.origin)["refs/backup/wt-removal/feat-x/20261202T093500Z"]).toBe(head);
    expect(runner.calls.some((call) => call.includes("--force"))).toBe(false);
    expect(runner.calls.some((call) => call.includes("commit-tree"))).toBe(false);
    expect(existsSync(paths.tree)).toBe(false);
  });

  it("keeps the tree when the backup name exists at the remote, and changes no ref", async () => {
    const paths = setup("exists");
    writeFileSync(join(paths.tree, "a.txt"), "changed\n");
    const ref = "refs/backup/wt-removal/feat-x/20261202T093500Z";
    // The ref that exists is an ancestor of the backup, so a push with no check moves it forward.
    const main = remoteRefs(paths.origin)["refs/heads/main"] as string;
    run(paths.origin, "update-ref", ref, main);
    const before = remoteRefs(paths.origin);
    const runner = recording("public");
    const outcome = await remove(paths, runner);
    expect(outcome.ok).toBe(false);
    expect(outcome.refused).toMatch(/exists at origin already/);
    expect(remoteRefs(paths.origin)).toEqual(before);
    expect(runner.calls.some((call) => call.includes("push"))).toBe(false);
    expect(runner.calls.some((call) => call.includes("--force"))).toBe(false);
    expect(readFileSync(join(paths.tree, "a.txt"), "utf8")).toBe("changed\n");
  });

  it("keeps the tree when git ls-remote does not give the pushed commit", async () => {
    const paths = setup("mismatch");
    writeFileSync(join(paths.tree, "new.txt"), "untracked\n");
    let lsRemote = 0;
    const runner = recording("public", (args, real) => {
      if (!args.includes("ls-remote")) return real;
      lsRemote += 1;
      // The first read is the check before the push. The second read is the check after it.
      return lsRemote === 2 ? { code: 0, stdout: `${"0".repeat(40)}\t${args.at(-1) as string}\n`, stderr: "" } : real;
    });
    const outcome = await remove(paths, runner);
    expect(outcome.ok).toBe(false);
    expect(outcome.refused).toMatch(/git ls-remote gives 0{40}/);
    expect(existsSync(join(paths.tree, "new.txt"))).toBe(true);
    expect(existsSync(join(paths.tree, ".git"))).toBe(true);
    expect(run(paths.app, "worktree", "list", "--porcelain")).toContain("app-wt/x");
  });

  it("pushes no backup with a file that looks like a secret to a public repository, and the index and files of the tree do not change", async () => {
    const paths = setup("secret");
    writeFileSync(join(paths.tree, "a.txt"), "changed\n");
    writeFileSync(join(paths.tree, ".env"), "TOKEN=fixture-not-a-secret\n");
    const index = readFileSync(join(paths.gitDir, "index"));
    const status = run(paths.tree, "status", "--porcelain");
    for (const visibility of ["public", "unknown"] as const) {
      const runner = recording(visibility);
      const outcome = await remove(paths, runner);
      expect(outcome.ok).toBe(false);
      expect(outcome.refused).toMatch(/looks like a secret \(\.env\)/);
      expect(outcome.refused).toMatch(visibility === "public" ? /is public/ : /unknown visibility/);
      expect(runner.calls.some((call) => call.includes("push"))).toBe(false);
    }
    expect(Object.keys(remoteRefs(paths.origin))).toEqual(["refs/heads/main"]);
    expect(readFileSync(join(paths.gitDir, "index")).equals(index)).toBe(true);
    expect(run(paths.tree, "status", "--porcelain")).toBe(status);
    expect(readFileSync(join(paths.tree, ".env"), "utf8")).toBe("TOKEN=fixture-not-a-secret\n");
    // A private repository gets the backup.
    const outcome = await remove(paths, recording("private"));
    expect(outcome).toMatchObject({ ok: true });
    expect(run(paths.origin, "show", "refs/backup/wt-removal/feat-x/20261202T093500Z:.env")).toBe("TOKEN=fixture-not-a-secret\n");
  });

  it("falls back to a backup branch when the remote refuses the name space of the backup refs", async () => {
    const paths = setup("fallback");
    const hook = join(paths.origin, "hooks", "pre-receive");
    writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do\n  case "$ref" in refs/backup/*) echo "refs/backup is closed" >&2; exit 1;; esac\ndone\nexit 0\n');
    chmodSync(hook, 0o755);
    writeFileSync(join(paths.tree, "a.txt"), "changed\n");
    const runner = recording("public");
    const outcome = await remove(paths, runner);
    const branch = "refs/heads/backup/wt-removal/feat-x-20261202T093500Z";
    expect(outcome).toMatchObject({ ok: true, backup: { ref: branch, fallback: true } });
    expect(outcome.steps.join(" ")).toMatch(/refused the name refs\/backup\/wt-removal\/feat-x\/20261202T093500Z/);
    expect(Object.keys(remoteRefs(paths.origin)).sort()).toEqual([branch, "refs/heads/main"]);
    expect(run(paths.origin, "show", `${branch}:a.txt`)).toBe("changed\n");
    expect(forced(runner.calls)).toBe(false);
    expect(existsSync(paths.tree)).toBe(false);
  });

  it("keeps the tree when its files change after the backup, and gives no --force", async () => {
    const paths = setup("late");
    writeFileSync(join(paths.tree, "a.txt"), "changed\n");
    let lsRemote = 0;
    const runner = recording("public", (args, real) => {
      if (args.includes("ls-remote") && ++lsRemote === 2) writeFileSync(join(paths.tree, "late.txt"), "late\n");
      return real;
    });
    const outcome = await remove(paths, runner);
    expect(outcome.ok).toBe(false);
    expect(outcome.refused).toBeNull();
    expect(outcome.steps.join(" ")).toMatch(/files of .* changed after its backup\. The tree stays/);
    expect(runner.calls.some((call) => call.includes("worktree") && call.includes("remove"))).toBe(false);
    expect(readFileSync(join(paths.tree, "late.txt"), "utf8")).toBe("late\n");
    expect(remoteRefs(paths.origin)["refs/backup/wt-removal/feat-x/20261202T093500Z"]).toBe(outcome.backup?.commit);
  });
});
