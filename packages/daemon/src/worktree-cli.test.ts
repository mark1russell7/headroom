import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { nodeRunner } from "@headroom/core";
import { cleanLines, worktreeCommand, type WorktreeOutput } from "./worktree-cli.ts";

describe("headroom worktree clean --orphans", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-orphans-")));
  afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  /** A root with a main checkout `app` and an orphan `app-old` with no change in 10 days. */
  const make = (name: string): { root: string; orphan: string } => {
    const root = join(base, name);
    mkdirSync(join(root, "app", ".git"), { recursive: true });
    const orphan = join(root, "app-old");
    mkdirSync(join(orphan, "src"), { recursive: true });
    writeFileSync(join(orphan, "src", "a.ts"), "export {};\n");
    mkdirSync(join(orphan, "node_modules", "x"), { recursive: true });
    writeFileSync(join(orphan, "node_modules", "x", "index.js"), "");
    const old = new Date(Date.now() - 10 * 86_400_000);
    for (const path of [join(orphan, "src"), join(orphan, "node_modules"), orphan]) utimesSync(path, old, old);
    return { root, orphan };
  };

  const capture = (): WorktreeOutput & { lines: string[]; errors: string[] } => {
    const lines: string[] = [];
    const errors: string[] = [];
    return { lines, errors, out: (text) => void lines.push(text), err: (text) => void errors.push(text) };
  };

  const run = (argv: string[], output: WorktreeOutput, commandLines: readonly string[] | null): Promise<number> =>
    worktreeCommand(argv, { output, runner: nodeRunner(), cwd: base, memory: async () => () => null, commandLines: async () => commandLines, connect: () => null, outerLease: undefined });

  it("gives the plan in a dry run, then deletes node_modules and keeps the source", async () => {
    const { root, orphan } = make("plain");
    const dry = capture();
    expect(await run(["clean", "--orphans", "--dry-run", "--root", root], dry, [])).toBe(0);
    expect(dry.lines[0]).toBe("A dry run. The cleanup deletes 1 build folders in 1 of 1 orphans. It keeps each source file.");
    expect(dry.lines[1]).toContain("would clean");
    expect(existsSync(join(orphan, "node_modules"))).toBe(true);
    const real = capture();
    expect(await run(["clean", "--orphans", "--root", root, "--json"], real, [])).toBe(0);
    expect(JSON.parse(real.lines.join("\n"))).toMatchObject({ dryRun: false, actions: [{ action: "clean", ok: true }] });
    expect(existsSync(join(orphan, "node_modules"))).toBe(false);
    expect(existsSync(join(orphan, "src", "a.ts"))).toBe(true);
  });

  it("skips an orphan that a running process names, and refuses a wrong --idle", async () => {
    const { root, orphan } = make("named");
    const output = capture();
    expect(await run(["clean", "--orphans", "--root", root], output, [`node ${join(orphan, "node_modules", "x", "index.js")}`])).toBe(0);
    expect(output.lines.join("\n")).toContain("the command line of a running process names the folder.");
    expect(existsSync(join(orphan, "node_modules"))).toBe(true);
    const wrong = capture();
    expect(await run(["clean", "--orphans", "--idle", "soon", "--root", root], wrong, [])).toBe(2);
    expect(wrong.errors[0]).toMatch(/^headroom worktree clean --orphans: /);
  });
});

describe("the lines of headroom worktree clean", () => {
  it("names the backup ref of each tree that a removal pushed first", () => {
    const backup = { remote: "origin", ref: "refs/backup/wt-removal/feat-x/20261202T093500Z", commit: "0123456789abcdef0123456789abcdef01234567", head: "f".repeat(40), snapshot: null, fallback: false };
    const lines = cleanLines(
      {
        dryRun: false,
        actions: [
          { path: "/r/git/app-wt/x", repo: "app", state: "keep", action: "remove", ok: true, detail: "removed", backup },
          { path: "/r/git/app-wt/y", repo: "app", state: "removable", action: "remove", ok: true, detail: "removed" },
        ],
        stopped: null,
        remaining: 0,
        availableMb: null,
        freeBefore: {},
        freeAfter: {},
      },
      { at: 0, roots: [], mains: [], trees: [], orphans: [], errors: [] },
    );
    expect(lines[0]).toMatch(/^Removed 2 worktrees/);
    expect(lines.filter((line) => line.includes("backed up"))).toEqual(["  backed up: /r/git/app-wt/x: origin refs/backup/wt-removal/feat-x/20261202T093500Z (0123456789ab)"]);
  });
});
