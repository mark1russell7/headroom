import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeRunner } from "@headroom/core";
import { afterEach, describe, expect, it } from "vitest";
import { type GitRunner, FilesRefused, gitText, newestKnown, PACK_REF_PREFIX, packEstimate, readSource, repositoryId, writePack } from "./remote-files.ts";

// The files of a remote lease with real git: the snapshot of the changes, and the pack that a clone reads.

const runner = nodeRunner();
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@example.com", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" }).trim();

function repo(): { root: string; app: string; clone: string } {
  const root = mkdtempSync(join(tmpdir(), "headroom-files-"));
  folders.push(root);
  const app = join(root, "app");
  const clone = join(root, "clone.git");
  mkdirSync(join(app, "src"), { recursive: true });
  git(app, "init", "-q", "-b", "main");
  git(app, "config", "core.autocrlf", "false");
  git(app, "remote", "add", "origin", "https://user:pass@github.com/Example/App.git");
  writeFileSync(join(app, "src", "a.txt"), "one\n");
  writeFileSync(join(app, "gone.txt"), "gone\n");
  writeFileSync(join(app, ".gitignore"), "ignored/\n");
  git(app, "add", "-A");
  git(app, "commit", "-q", "-m", "first");
  git(root, "init", "-q", "--bare", clone);
  return { root, app, clone };
}

/** This function takes a pack into a clone, as the worker does. */
const take = (clone: string, file: string, commit: string): string => git(clone, "fetch", "-q", "--no-tags", file, `+${PACK_REF_PREFIX}/*:refs/leases/${commit}/*`);

describe("the files of a remote lease", () => {
  it("asks git for its folders and its commit in one start", async () => {
    const { root, app } = repo();
    writeFileSync(join(app, "src", "a.txt"), "two\n");
    const asked: string[] = [];
    const counted: GitRunner = { ...runner, git: (args, options) => (asked.push(args[2] ?? ""), runner.git(args, options)) };
    const source = await readSource(join(app, "src"), counted);
    expect(source).toMatchObject({ folder: "src", head: git(app, "rev-parse", "HEAD"), changed: ["src/a.txt"] });
    expect(asked).toEqual(["rev-parse", "remote", "read-tree", "add", "write-tree", "commit-tree", "diff-tree", "rev-list"]);
    git(app, "checkout", "-q", "--", ".");
    asked.length = 0;
    expect(await readSource(app, counted)).toMatchObject({ folder: "", commit: source.head, changed: [] });
    expect(asked).toEqual(["rev-parse", "remote", "read-tree", "add", "write-tree", "rev-list"]);
    await expect(readSource(root, counted)).rejects.toThrow(/not in a git repository/);
  });

  it("names a GitHub repository with no credential, and no other one", () => {
    expect(repositoryId("https://user:pass@github.com/Example/App.git")).toBe("github.com/example/app");
    expect(repositoryId("git@github.com:Example/App.git")).toBe("github.com/example/app");
    expect(repositoryId("https://example.com/a/b.git")).toBeNull();
    expect(repositoryId("")).toBeNull();
  });

  it("estimates the pack from the objects that the worker does not have", async () => {
    const { app } = repo();
    const first = await readSource(app, runner);
    writeFileSync(join(app, "big.bin"), randomBytes(200_000));
    const second = await readSource(app, runner);
    const all = await packEstimate(second, null, runner);
    const some = await packEstimate(second, first.commit, runner);
    expect(some).toBeGreaterThan(190_000);
    expect(all).toBeGreaterThan(some);
    expect(await packEstimate(second, second.commit, runner)).toBe(0);
    // An estimate that git cannot give counts as 0, so it does not stop the run.
    expect(await packEstimate(second, "0".repeat(40), runner)).toBe(0);
  });

  it("gives the commit of a clean tree, and its own folder", async () => {
    const { app } = repo();
    const source = await readSource(join(app, "src"), runner);
    expect(source).toMatchObject({ folder: "src", repository: "github.com/example/app", changed: [] });
    expect(source.commit).toBe(source.head);
    expect(source.known).toEqual([source.head]);
  });

  it("carries each change of the tree, and it changes no file, index or ref of the caller", async () => {
    const { root, app, clone } = repo();
    const binary = Buffer.from([0, 255, 10, 13, 0, 128]);
    writeFileSync(join(app, "src", "a.txt"), "two\n");
    writeFileSync(join(app, "src", "new.bin"), binary);
    rmSync(join(app, "gone.txt"));
    mkdirSync(join(app, "ignored"));
    writeFileSync(join(app, "ignored", "x"), "x");
    if (process.platform !== "win32") {
      writeFileSync(join(app, "tool.sh"), "#!/bin/sh\n");
      chmodSync(join(app, "tool.sh"), 0o755);
    }
    const before = [git(app, "status", "--porcelain"), git(app, "for-each-ref")];
    const source = await readSource(app, runner);
    const pack = await writePack(source, null, root, runner);
    expect([git(app, "status", "--porcelain"), git(app, "for-each-ref")]).toEqual(before);
    expect(source.changed.filter((name) => name !== "tool.sh")).toEqual(["src/a.txt", "src/new.bin"]);

    take(clone, pack.file as string, source.commit);
    const tree = join(root, "tree");
    git(clone, "worktree", "add", "-q", "--detach", tree, source.commit);
    git(tree, "reset", "-q", "--mixed", source.head);
    expect(git(tree, "rev-parse", "HEAD")).toBe(source.head);
    expect(git(tree, "status", "--porcelain")).toBe(before[0]);
    expect(readFileSync(join(tree, "src", "new.bin"))).toEqual(binary);
    if (process.platform !== "win32") expect(statSync(join(tree, "tool.sh")).mode & 0o111).not.toBe(0);
  });

  it("sends only the commits that the worker does not have, and nothing for a commit that it has", async () => {
    const { root, app, clone } = repo();
    writeFileSync(join(app, "big.bin"), Buffer.from(Array.from({ length: 60_000 }, (_, i) => (i * 7919 + (i >> 3) * 31) % 251)));
    git(app, "add", "-A");
    git(app, "commit", "-q", "-m", "second");
    const first = await readSource(app, runner);
    const full = await writePack(first, await newestKnown(clone, first.known, runner), root, runner);
    take(clone, full.file as string, first.commit);

    writeFileSync(join(app, "src", "a.txt"), "three\n");
    const next = await readSource(app, runner);
    const have = await newestKnown(clone, next.known, runner);
    expect(have).toBe(first.head);
    const small = await writePack(next, have, root, runner);
    expect(small.bytes).toBeGreaterThan(0);
    expect(small.bytes).toBeLessThan(full.bytes);
    take(clone, small.file as string, next.commit);

    // The same files give the same snapshot commit, so a second run sends nothing.
    const again = await readSource(app, runner);
    expect(again.commit).toBe(next.commit);
    expect(await writePack(again, await newestKnown(clone, again.known, runner), root, runner)).toEqual({ file: null, bytes: 0 });
  });

  it("refuses a changed file that looks like a secret, a folder with no repository and a remote that is not GitHub", async () => {
    const { root, app } = repo();
    writeFileSync(join(app, "secrets.yaml"), "x");
    await expect(readSource(app, runner)).rejects.toThrow(new FilesRefused("the changed file secrets.yaml looks like a secret"));
    rmSync(join(app, "secrets.yaml"));
    git(app, "remote", "set-url", "origin", join(root, "clone.git"));
    await expect(readSource(app, runner)).rejects.toThrow(/no remote `origin` on GitHub/);
    const plain = join(root, "plain");
    mkdirSync(plain);
    await expect(readSource(plain, runner)).rejects.toThrow(FilesRefused);
  });

  it("tells the cause of a git command that fails, and leaves no ref after a failed pack", async () => {
    const { root, app } = repo();
    await expect(gitText(runner, app, ["rev-parse", "--verify", "nothing"])).rejects.toThrow(/^git rev-parse failed: /);
    const source = await readSource(app, runner);
    await expect(writePack(source, "0".repeat(40), root, runner)).rejects.toThrow(/git bundle failed/);
    expect(git(app, "for-each-ref", PACK_REF_PREFIX)).toBe("");
  });
});
