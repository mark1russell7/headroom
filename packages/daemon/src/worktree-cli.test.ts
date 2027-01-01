import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { endedRemovals, nodeRunner, type FolderHolder } from "@headroom/core";
import type { Connection } from "./client.ts";
import type { DiskReport } from "./disk-report.ts";
import { worktreeLogPath, worktreeRemovalsPath } from "./paths.ts";
import { cleanLines, readWorktreePlan, readWorktreeRecord, savedSizes, systemRunner, worktreeCommand, type WorktreeOutput } from "./worktree-cli.ts";

const hasGit = ((): boolean => {
  try {
    execFileSync("git", ["--version"]);
    return true;
  } catch {
    return false;
  }
})();
/** This function gives a text with forward slashes, the form that git gives on Windows. */
const slashes = (text: string): string => text.replaceAll("\\", "/");
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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

  it("walks only the main checkout of --repo, and refuses a --repo with no .git folder (h265)", async () => {
    const { root, orphan } = make("repo");
    mkdirSync(join(root, "lib", ".git"), { recursive: true });
    const all = capture();
    expect(await run(["list", "--root", root, "--json"], all, [])).toBe(0);
    const mains = (output: { lines: string[] }): string[] => (JSON.parse(output.lines.join("\n")) as { mains: string[] }).mains;
    expect(mains(all).sort()).toEqual([join(root, "app"), join(root, "lib")].sort());
    const one = capture();
    expect(await run(["list", "--root", root, "--repo", join(root, "lib"), "--json"], one, [])).toBe(0);
    expect(mains(one)).toEqual([join(root, "lib")]);
    // The orphan app-old is next to the main checkout app, so a dry run of lib alone has no action.
    const dry = capture();
    expect(await run(["clean", "--orphans", "--dry-run", "--root", root, "--repo", join(root, "lib"), "--json"], dry, [])).toBe(0);
    expect(JSON.parse(dry.lines.join("\n"))).toMatchObject({ actions: [] });
    const wrong = capture();
    expect(await run(["list", "--root", root, "--repo", orphan], wrong, [])).toBe(2);
    expect(wrong.errors.join("\n")).toContain("is not a main checkout");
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

describe("the lines of a run that stopped its scan at --max (H263)", () => {
  const scan = { at: 0, roots: [], mains: [], trees: [], orphans: [], errors: [] };
  const base = { dryRun: false, stopped: "max" as const, remaining: 3, availableMb: null, freeBefore: {}, freeAfter: {} };
  it("says that more trees are not read, and gives no exact count", () => {
    const lines = cleanLines({ ...base, unread: true, actions: [{ path: "/r/a", repo: "a", state: "removable", action: "remove", ok: true, detail: "removed" }] }, { ...scan, unread: true }).join("\n");
    expect(lines).toContain("more trees not read");
    expect(lines).toContain("The run read no orphans.");
    expect(lines).not.toMatch(/\d+ trees are for the next run/);
    expect(lines).not.toContain("changed no tree");
    expect(cleanLines({ ...base, unread: true, actions: [] }, { ...scan, unread: true }).join("\n")).toContain("Start it with no --max to read each tree.");
  });
  it("gives the exact count for a scan of each tree", () => {
    expect(cleanLines({ ...base, actions: [] }, scan).join("\n")).toContain("3 trees are for the next run.");
  });
});

describe.skipIf(!hasGit)("headroom worktree clean --max (H263)", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-max-")));
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  it("writes a plan for the whole scan only, and no plan for a part", async () => {
    const empty = join(base, "empty.gitconfig");
    writeFileSync(empty, "");
    for (const [name, value] of Object.entries({ HEADROOM_HOME: join(base, "home"), GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" })) vi.stubEnv(name, value);
    const root = join(base, "git");
    mkdirSync(join(root, "app"), { recursive: true });
    const git = (...args: string[]): string => execFileSync("git", args, { cwd: join(root, "app"), encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "first");
    for (const name of ["a", "b", "c"]) git("worktree", "add", "-q", "-b", name, join(root, "app-wt", name));
    const call = async (...argv: string[]): Promise<string> => {
      const lines: string[] = [];
      await worktreeCommand(["clean", "--dry-run", "--idle", "0s", "--root", root, ...argv], { output: { out: (text) => void lines.push(text), err: () => undefined }, runner: nodeRunner(), cwd: base, memory: async () => () => null, commandLines: async () => [], connect: () => null, outerLease: undefined });
      return lines.join("\n");
    };
    const part = await call("--max", "1");
    expect(part).toContain("more trees not read");
    expect(part).not.toContain("The plan is in");
    const whole = await call();
    expect(whole).not.toContain("more trees not read");
    expect(whole).toContain("The plan is in");
  });
});

describe.skipIf(!hasGit)("headroom worktree remove (H257)", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-remove-")));
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  it("writes a line to the worktree log for a removal and for a refusal, with a --root outside the default roots", async () => {
    const empty = join(base, "empty.gitconfig");
    writeFileSync(empty, "");
    for (const [name, value] of Object.entries({ HEADROOM_HOME: join(base, "home"), GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" })) vi.stubEnv(name, value);
    const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });
    const root = join(base, "elsewhere");
    mkdirSync(root);
    git(base, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(base, "clone", "-q", join(base, "origin.git"), join(root, "app"));
    const app = join(root, "app");
    writeFileSync(join(app, "a.txt"), "a\n");
    git(app, "add", ".");
    git(app, "commit", "-q", "-m", "first");
    git(app, "push", "-q", "origin", "HEAD:main");
    const tree = join(root, "app-wt", "t");
    git(app, "worktree", "add", "-q", "-b", "t", tree);
    const output: WorktreeOutput = { out: () => undefined, err: () => undefined };
    const run = (argv: string[]): Promise<number> =>
      worktreeCommand(argv, { output, runner: nodeRunner(), cwd: base, memory: async () => () => null, commandLines: async () => [], connect: () => null, outerLease: undefined });
    // A root that does not hold the tree: the removal refuses it
    mkdirSync(join(base, "other"));
    expect(await run(["remove", tree, "--root", join(base, "other")])).toBe(1);
    expect(await run(["remove", tree, "--root", root])).toBe(0);
    expect(existsSync(tree)).toBe(false);
    // A cleanup writes the line of each tree and the entry of its removal. The daemon reads its counts from the last record.
    git(app, "worktree", "add", "-q", "-b", "u", tree);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 48 * 3_600_000 });
    try {
      expect(await run(["clean", "--root", root, "--min-free-mem", "0m", "--pause", "0s"])).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(existsSync(tree)).toBe(false);
    const ended = endedRemovals(worktreeRemovalsPath(), nodeRunner());
    expect(ended.map((entry) => slashes(entry.path))).toEqual([slashes(tree)]);
    expect(ended).toMatchObject([{ main: app, repo: "app", ok: true }]);
    expect(readWorktreeRecord()?.clean).toMatchObject({ removed: 1, failed: 0, remaining: 0 });
    const lines = slashes(readFileSync(worktreeLogPath(), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toMatch(new RegExp(`^\\S+ remove ok ${escape(slashes(tree))} \\S`));
    expect(lines[0]).toMatch(new RegExp(`^\\S+ remove-refused failed ${escape(slashes(tree))} \\S`));
    expect(lines[1]).toMatch(new RegExp(`^\\S+ remove ok ${escape(slashes(tree))}`));
    // The plan has the count of the real starts of the dry run. The limit is 4 for the main checkout and 2 for each idle tree.
    for (let index = 0; index < 3; index++) git(app, "worktree", "add", "-q", "-b", `p${index}`, join(root, "app-wt", `p${index}`));
    // The trees are new, so they are active: the run reads them from the files of git and starts nothing.
    expect(await run(["clean", "--dry-run", "--root", root])).toBe(0);
    expect(readWorktreePlan()?.starts).toBe(0);
    // The time of the file is not the time in the index, so the files of git do not make the state sure and git status starts.
    // Without this line, git status starts only when the index and the file have the same instant, and a slow computer starts none.
    for (let index = 0; index < 3; index++) utimesSync(join(root, "app-wt", `p${index}`, "a.txt"), 1_700_000_000, 1_700_000_000);
    await new Promise((done) => setTimeout(done, 50));
    expect(await run(["clean", "--dry-run", "--idle", "10ms", "--root", root])).toBe(0);
    const plan = readWorktreePlan();
    expect(plan?.starts).toBeGreaterThan(0);
    expect(plan?.starts).toBeLessThanOrEqual(4 + 2 * 3);
  });
});

// H262: only Windows refuses the delete of a file that a live process holds open.
describe.skipIf(!hasGit || process.platform !== "win32")("headroom worktree remove of a held tree (H262)", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-held-")));
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  it("fails, and names the pid and the program of the process that holds a file, never its command line", { timeout: 90_000 }, async () => {
    const empty = join(base, "empty.gitconfig");
    writeFileSync(empty, "");
    for (const [name, value] of Object.entries({ HEADROOM_HOME: join(base, "home"), GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" })) vi.stubEnv(name, value);
    const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });
    const root = join(base, "git");
    mkdirSync(root);
    git(base, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(base, "clone", "-q", join(base, "origin.git"), join(root, "app"));
    const app = join(root, "app");
    writeFileSync(join(app, ".gitignore"), "held/\n");
    git(app, "add", ".");
    git(app, "commit", "-q", "-m", "first");
    git(app, "push", "-q", "origin", "HEAD:main");
    const tree = join(root, "app-wt", "t");
    git(app, "worktree", "add", "-q", "-b", "t", tree);
    // The holder opens a file of the tree with no share mode, as a compiler that reads a file can.
    mkdirSync(join(tree, "held"));
    const script = join(tree, "held", "hold.cjs");
    writeFileSync(script, 'const fs = require("node:fs");\nfs.openSync(__dirname + "/x.txt", fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.UV_FS_O_EXLOCK);\nprocess.stdout.write("ready\\n");\nsetTimeout(() => {}, 60000);\n');
    const holder = spawn(process.execPath, [script], { cwd: join(tree, "held"), stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.on("data", (chunk: Buffer) => chunk.toString("utf8").includes("ready") && resolve());
        holder.once("exit", () => reject(new Error("the holder ended before it held the file")));
      });
      const lines: string[] = [];
      const output: WorktreeOutput = { out: (text) => void lines.push(text), err: (text) => void lines.push(text) };
      const code = await worktreeCommand(["remove", tree, "--root", root], { output, runner: nodeRunner(), cwd: base, memory: async () => () => null, commandLines: async () => [], connect: () => null, outerLease: undefined });
      const text = lines.join("\n");
      expect(code).toBe(1);
      expect(text).toContain(`Process ${holder.pid} (owner `);
      expect(text).toContain(`Its program is ${process.execPath}.`);
      expect(text).not.toContain("hold.cjs");
    } finally {
      holder.kill();
    }
  });
});

describe("headroom worktree remove of a folder that git does not list", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-empty-")));
  beforeEach(() => void vi.stubEnv("HEADROOM_HOME", join(base, "home")));
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  const root = join(base, "git");

  const run = async (path: string, runner = nodeRunner(), connection: Connection | null = null): Promise<{ code: number; text: string; waits: number[] }> => {
    const lines: string[] = [];
    const waits: number[] = [];
    const output: WorktreeOutput = { out: (text) => void lines.push(text), err: (text) => void lines.push(text) };
    const code = await worktreeCommand(["remove", path, "--root", root], { output, runner, cwd: base, memory: async () => () => null, commandLines: async () => [], connect: () => connection, outerLease: undefined, treeProcesses: async () => [], sleep: async (ms) => void waits.push(ms) });
    return { code, text: lines.join("\n"), waits };
  };

  it("removes an empty folder and exits with 0, also after a first delete that fails", async () => {
    const left = join(root, "app-wt", "left");
    mkdirSync(left, { recursive: true });
    const first = await run(left);
    expect(first.code).toBe(0);
    expect(first.text).toContain("The folder is empty and has no links");
    expect(existsSync(left)).toBe(false);
    mkdirSync(left);
    const real = nodeRunner();
    let calls = 0;
    const second = await run(left, {
      ...real,
      removeTree: (path) => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
        real.removeTree(path);
      },
    });
    expect(second).toMatchObject({ code: 0, waits: [1000] });
    expect(existsSync(left)).toBe(false);
  });

  it("refuses a folder where a job of the daemon runs, and a daemon that does not answer", async () => {
    const left = join(root, "app-wt", "busy");
    mkdirSync(left, { recursive: true });
    const calls: string[] = [];
    const daemon = (answer: () => unknown): Connection => ({ endpoint: "test", call: async <T>(path: readonly string[]) => (calls.push(path.join(".")), answer() as T) });
    const busy = await run(left, nodeRunner(), daemon(() => ({ leases: [{ id: "ab12", job: "tests of app", state: "granted", folder: left }] })));
    expect(busy.code).toBe(1);
    expect(busy.text).toContain("tests of app (lease ab12, running");
    const silent = await run(left, nodeRunner(), daemon(() => { throw new Error("no answer"); }));
    expect(silent.code).toBe(1);
    expect(silent.text).toContain("the daemon did not give the folders of its jobs (no answer)");
    expect(existsSync(left)).toBe(true);
    expect((await run(left, nodeRunner(), daemon(() => ({ leases: [] })))).code).toBe(0);
    expect(calls).toEqual(["resources.status", "resources.status", "resources.status"]);
  });

  it("refuses a folder with one file, and names the condition that failed", async () => {
    const full = join(root, "app-wt", "full");
    mkdirSync(full, { recursive: true });
    writeFileSync(join(full, "a.txt"), "a\n");
    const result = await run(full);
    expect(result.code).toBe(1);
    expect(result.text).toContain("It has no .git file, headroom has no record of a removal that it started there, and the folder is not empty (1 entry).");
    expect(existsSync(join(full, "a.txt"))).toBe(true);
  });
});

describe("the sizes of the last full disk report (H72)", () => {
  const now = Date.parse("2027-01-01T12:00:00.000Z");
  const item = (path: string, diskMb: number, partial = false) => ({ id: path, label: path, paths: [path], drive: null, class: "ask" as const, mb: 1, diskMb, files: 1, partial, missing: false, links: 0, errors: 0 });
  const report = (hours: number): DiskReport => {
    const at = new Date(now - hours * 3_600_000).toISOString();
    return { version: 1, at, mode: "full", drive: null, ms: 1, budgetMs: 1, drives: [], items: [item("/a", 7), item("/b", 9, true)], deep: [], notes: [], summary: { at, mode: "full", ms: 1, drives: [], top: [], partial: 1 } };
  };

  it("walks only a tree with no full size in the report, and uses no report of more than 36 hours", async () => {
    const walked: string[] = [];
    const runner = { measure: (path: string) => (walked.push(path), Promise.resolve({ bytes: 5, newestMs: 1, partial: false })) };
    const saved = savedSizes(report(35), runner, now);
    expect(saved?.at).toBe(report(35).at);
    expect(await Promise.all(["/a", "/b", "/c"].map(async (path) => (await saved?.measure(path))?.bytes))).toEqual([7 * 1024 * 1024, 5, 5]);
    expect(walked).toEqual(["/b", "/c"]);
    expect(await savedSizes(report(1), {}, now)?.measure("/c")).toMatchObject({ partial: true });
    expect(savedSizes(report(37), runner, now)).toBeNull();
    expect(savedSizes(null, runner, now)).toBeNull();
  });
});

describe("headroom worktree list --merged (H72)", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-merged-")));
  afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const main = join(base, "app");
  const done = join(base, "app-done");
  const git = (folder: string, ...args: string[]): void =>
    void execFileSync("git", ["-C", folder, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args], { stdio: "ignore" });

  /** This function runs the list with a daemon that knows one job, or with no daemon. */
  const list = async (argv: string[], holders: readonly FolderHolder[] | null): Promise<{ code: number; lines: string[] }> => {
    const lines: string[] = [];
    const connection = { call: async (path: readonly string[]) => (path[1] === "folderHolders" ? holders : path[1] === "lease" ? { id: "l1", state: "granted" } : {}), close: () => undefined };
    const code = await worktreeCommand(["list", "--root", base, ...argv], {
      output: { out: (text) => void lines.push(text), err: () => undefined },
      runner: systemRunner(),
      cwd: base,
      memory: async () => () => null,
      commandLines: async () => [],
      connect: () => (holders === null ? null : (connection as unknown as Connection)),
      outerLease: "outer",
    });
    return { code, lines };
  };

  it("names the holder of the tree, and says so when no daemon answers", async () => {
    mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    git(main, "commit", "-q", "--allow-empty", "-m", "first");
    git(main, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(main, "worktree", "add", "-q", "-b", "done", done);
    const known = await list(["--merged"], [{ folder: done, holder: "session:shop", at: 1 }]);
    expect(known.code).toBe(0);
    expect(known.lines[0]).toBe("Worktrees with a finished branch: 1 (merged 1, gone 0).");
    expect(known.lines[1]).toBe("session:shop: 1");
    expect(known.lines[2]).toContain(`${slashes(done)}  done (merged, active, last change `);
    const alone = await list(["--merged"], null);
    expect(alone.lines[1]).toBe("No known owner: 1");
    expect(alone.lines).toContain("The daemon did not answer, so the list names no owner.");
    const json = await list(["--merged", "--json"], null);
    expect(JSON.parse(json.lines.join("\n"))).toMatchObject({ holders: false, unknown: 0, owners: [{ holder: null, trees: [{ branch: "done", end: "merged" }] }] });
    expect(existsSync(done)).toBe(true);
  });

  it("gives each tree with its owner and its size, and refuses the two lists at the same time", async () => {
    writeFileSync(join(done, "big.bin"), Buffer.alloc(3 * 1024 * 1024, 1));
    const known = await list(["--owners"], [{ folder: done, holder: "session:shop", at: 1 }]);
    expect(known.code).toBe(0);
    expect(known.lines.slice(0, 2)).toEqual(["Worktrees: 1, 3 MB.", "session:shop: 1, 3 MB"]);
    expect(known.lines[2]).toContain(`${slashes(done)}  3 MB (done, active, last change `);
    const alone = await list(["--owners", "--json"], null);
    expect(JSON.parse(alone.lines.join("\n"))).toMatchObject({ holders: false, owners: [{ holder: null, trees: [{ branch: "done", partial: false }] }] });
    const text = await list(["--owners"], null);
    expect(text.lines[1]).toMatch(/^repository .+ \(no job ran in these trees\): 1, 3 MB$/);
    expect((await list(["--owners", "--merged"], [])).code).toBe(2);
  });
});
