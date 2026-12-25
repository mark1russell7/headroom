import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkoutCommit } from "./worktrees.ts";

const COMMIT = "c".repeat(40);
const OTHER = "d".repeat(40);

/** This function gives a reader of false files, by path. */
const files = (entries: Readonly<Record<string, string>>): { readText: (path: string) => string | null } => {
  const byPath = new Map(Object.entries(entries).map(([path, text]) => [join(path), text]));
  return { readText: (path) => byPath.get(join(path)) ?? null };
};

describe("the commit of a checkout from its files", () => {
  it("reads a detached HEAD, a branch and a packed branch of a main checkout", () => {
    expect(checkoutCommit("/r/app", files({ "/r/app/.git/HEAD": `${COMMIT}\n` }))).toBe(COMMIT);
    expect(checkoutCommit("/r/app", files({ "/r/app/.git/HEAD": "ref: refs/heads/main\n", "/r/app/.git/refs/heads/main": `${COMMIT}\n` }))).toBe(COMMIT);
    const packed = `# pack-refs with: peeled\n${OTHER} refs/heads/main-2\n${COMMIT} refs/heads/main\n`;
    expect(checkoutCommit("/r/app", files({ "/r/app/.git/HEAD": "ref: refs/heads/main\n", "/r/app/.git/packed-refs": packed }))).toBe(COMMIT);
  });

  it("reads the branch of a linked tree from the common git folder", () => {
    const tree = { "/r/wt/.git": "gitdir: /r/app/.git/worktrees/wt\n", "/r/app/.git/worktrees/wt/HEAD": "ref: refs/heads/feat\n", "/r/app/.git/worktrees/wt/commondir": "../..\n" };
    expect(checkoutCommit("/r/wt", files({ ...tree, "/r/app/.git/refs/heads/feat": `${COMMIT}\n`, "/r/app/.git/HEAD": `${OTHER}\n` }))).toBe(COMMIT);
  });

  it("gives null outside a checkout, for a branch with no commit, and for a text that is no commit", () => {
    expect(checkoutCommit("/r/app", files({}))).toBeNull();
    expect(checkoutCommit("/r/app", files({ "/r/app/.git/HEAD": "ref: refs/heads/main\n" }))).toBeNull();
    expect(checkoutCommit("/r/app", files({ "/r/app/.git/HEAD": "not a commit\n" }))).toBeNull();
  });
});
