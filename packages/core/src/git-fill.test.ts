import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runGitSync } from "@procedures/git/objects";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fillMissingObjects } from "./git-fill.ts";

/** The files of the fixture. Each one is a missing object in a partial clone with no checkout. */
const FILES = 20;
let folder = "";
let clone = "";
let names = 0;

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" });
}

/** This function makes a partial clone of the fixture with no file contents, and gives its folder. */
function partialClone(): string {
  const path = join(folder, `clone-${(names += 1)}`);
  git(["clone", "-q", "--no-checkout", "--filter=blob:none", pathToFileURL(join(folder, "source")).href, path], folder);
  return path;
}

/** This function runs `work` and gives the number of git processes that it started, from the trace of git itself. */
function gitStarts(work: () => void): number {
  const file = join(folder, `trace-${(names += 1)}.json`);
  writeFileSync(file, "");
  vi.stubEnv("GIT_TRACE2_EVENT", file);
  work();
  vi.stubEnv("GIT_TRACE2_EVENT", undefined);
  return readFileSync(file, "utf8").split("\n").filter((line) => line.startsWith('{"event":"start"')).length;
}

/** This function reads each file of the revision with its own command, as a script does. No version of git can join these reads in one fetch. */
function readEach(): void {
  for (let file = 0; file < FILES; file += 1) git(["cat-file", "blob", `HEAD:file-${file}.txt`], clone);
}

/** A search in all the files of one revision. An older git gets the missing files one by one, and a newer git can get them together. */
function search(): void {
  git(["grep", "-c", "the text", "HEAD"], clone);
}

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "headroom-git-fill-"));
  const source = join(folder, "source");
  mkdirSync(source);
  git(["init", "-q", "-b", "main"], source);
  for (const [name, value] of [["uploadpack.allowFilter", "true"], ["uploadpack.allowAnySHA1InWant", "true"], ["user.name", "t"], ["user.email", "t@example.com"]] as const) git(["config", name, value], source);
  for (let file = 0; file < FILES; file += 1) writeFileSync(join(source, `file-${file}.txt`), `the text of the file ${file}\n`);
  git(["add", "."], source);
  git(["commit", "-q", "--no-gpg-sign", "-m", "files"], source);
});
beforeEach(() => {
  clone = partialClone();
});
afterEach(() => void vi.unstubAllEnvs());
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("the fill of a partial clone", () => {
  it("starts less than half of the git processes of a work that gets the files one by one", () => {
    const before = gitStarts(readEach);
    // Each read starts a fetch, with more processes under it.
    expect(before).toBeGreaterThan(3 * FILES);
    clone = partialClone();
    const after = gitStarts(() => {
      expect(fillMissingObjects(clone)).toEqual({ outcome: "filled", remote: "origin", missing: FILES });
      readEach();
    });
    // The reads start no fetch. The rest does not grow with the files: the setting, the list, and the one fetch with its children.
    expect(after).toBeLessThanOrEqual(FILES + 7);
    expect(after).toBeLessThan(before / 2);
  }, 60_000);

  it("starts at most 8 git processes for the fill and a search, for each count of files", () => {
    const starts = gitStarts(() => {
      fillMissingObjects(clone);
      search();
    });
    expect(starts).toBeLessThanOrEqual(8);
  }, 60_000);

  it("gets nothing for a clone with all the files of the revision, and for a whole clone", () => {
    expect(fillMissingObjects(clone, "origin/main").outcome).toBe("filled");
    expect(fillMissingObjects(clone, "HEAD")).toEqual({ outcome: "complete", remote: "origin", missing: 0 });
    expect(fillMissingObjects(join(folder, "source"))).toEqual({ outcome: "whole", remote: null, missing: 0 });
  }, 60_000);

  it("throws for a folder with no clone, for a revision that is not there, and for an option as a revision", () => {
    expect(() => fillMissingObjects(folder)).toThrow(/git config failed/);
    expect(() => fillMissingObjects(clone, "no-such-revision")).toThrow(/git rev-list failed/);
    expect(() => fillMissingObjects(clone, "--all")).toThrow(/git rev-list failed/);
  }, 60_000);

  it("throws when the fetch fails, and the files stay missing", () => {
    const fails: typeof runGitSync = (root, args, input) => (args.includes("fetch") ? { exitCode: 128, stdout: Buffer.alloc(0), stderr: "fatal: unable to access 'https://user:hunter2@example.com/shop.git'\nmore" } : runGitSync(root, args, input));
    expect(() => fillMissingObjects(clone, "HEAD", fails)).toThrow("git fetch failed (128): fatal: unable to access 'https://example.com/shop.git'");
    expect(fillMissingObjects(clone).missing).toBe(FILES);
  }, 60_000);
});
