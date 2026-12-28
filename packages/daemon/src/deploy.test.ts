import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  copySchema,
  currentCli,
  currentLink,
  deploy,
  deployStatusLines,
  linkTarget,
  pointLink,
  readDeployState,
  releaseDir,
  rollback,
  RELEASES_KEPT,
  runProgram,
  smokeOf,
  stableCli,
  storeCheckOf,
  storeVersion,
  type DeployPaths,
  type ProgramResult,
  type RollbackOps,
} from "./deploy.ts";
import { commandCmdFile } from "./shell-gone.ts";

const OK: ProgramResult = { code: 0, out: "" };
const GIT_ID = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"];

let root = "";
let checkout = "";
let paths: DeployPaths;

/** This function runs git in the fixture and throws when git fails. */
function git(args: readonly string[], cwd: string = checkout): string {
  const result = runProgram("git", [...GIT_ID, ...args], cwd, 60_000);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.out}`);
  return result.out.trim();
}

/** This function commits a CLI with this text and gives the commit. */
function commitCli(text: string, message: string): string {
  const file = join(checkout, "packages", "daemon", "src", "cli.ts");
  mkdirSync(join(checkout, "packages", "daemon", "src"), { recursive: true });
  writeFileSync(file, text);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", message]);
  return git(["rev-parse", "HEAD"]);
}

/** This function runs `help` of the CLI through the link `current`, as the command file does. */
function helpThroughLink(): ProgramResult {
  return runProgram(process.execPath, ["--no-warnings", currentCli(paths.releases), "help"], root, 60_000);
}

interface Calls {
  readonly pointed: string[];
  readonly installs: string[];
  readonly stops: number[];
  readonly starts: number[];
}

/** This function gives operations with real git and a real smoke check, and a fake install, store check and service. */
function opsFor(calls: Calls, overrides: Partial<RollbackOps> = {}): RollbackOps {
  let clock = 1_000;
  return {
    git: (args, cwd) => runProgram("git", [...GIT_ID, ...args], cwd, 60_000),
    install: (release) => (calls.installs.push(release), OK),
    smoke: smokeOf(),
    storeCheck: () => ({ code: 0, out: "{}" }),
    pointService: (cli) => (calls.pointed.push(cli), OK),
    stopService: () => (calls.stops.push(1), OK),
    startService: () => (calls.starts.push(1), OK),
    now: () => (clock += 1_000),
    log: () => undefined,
    ...overrides,
  };
}

/** This function tells if the link `current` points to a folder. */
const linkIs = (folder: string): boolean => {
  const target = linkTarget(currentLink(paths.releases));
  const norm = (path: string): string => (process.platform === "win32" ? realpathSync(path).toLowerCase() : realpathSync(path));
  return target !== null && norm(target) === norm(folder);
};

const newCalls = (): Calls => ({ pointed: [], installs: [], stops: [], starts: [] });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "headroom-deploy-"));
  checkout = join(root, "tools");
  mkdirSync(checkout);
  git(["init", "-q", "-b", "main"]);
  paths = { checkout, releases: join(root, "tools-releases"), stores: [], backups: join(root, "backups") };
});

afterEach(() => {
  // The fixture holds the checkout, its locked release worktrees and the stores. All of it goes.
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe("deploy: the gate of H234", () => {
  it("never leaves the CLI unable to load when the new commit imports a package that is not installed", () => {
    const a = commitCli('console.log("help of release A");\n', "release A");
    const calls = newCalls();
    const first = deploy(paths, opsFor(calls), { ref: a });
    expect(first).toMatchObject({ ok: true, changed: true });
    expect(helpThroughLink()).toEqual({ code: 0, out: "help of release A\n" });

    // Commit B needs a package that the install does not bring.
    const b = commitCli('import "headroom-missing-package-h234";\nconsole.log("help of release B");\n', "release B");
    const during: ProgramResult[] = [];
    const ops = opsFor(calls, {
      // During the install of B, the CLI through the link must still load.
      install: (release) => (calls.installs.push(release), during.push(helpThroughLink()), OK),
    });
    const second = deploy(paths, ops, { ref: b });
    expect(second).toMatchObject({ ok: false, step: "smoke" });
    expect(during).toEqual([{ code: 0, out: "help of release A\n" }]);
    expect(helpThroughLink()).toEqual({ code: 0, out: "help of release A\n" });
    expect(linkIs(releaseDir(paths.releases, a))).toBe(true);
    // The service still points to the link, and the failed deploy did not point it again.
    expect(calls.pointed).toEqual([currentCli(paths.releases)]);
    expect(readDeployState(paths.releases).releases.map((record) => record.sha)).toEqual([a]);
  });

  it("does not switch when the install fails", () => {
    const a = commitCli('console.log("A");\n', "A");
    const calls = newCalls();
    expect(deploy(paths, opsFor(calls), { ref: a }).ok).toBe(true);
    const b = commitCli('console.log("B");\n', "B");
    const failed = deploy(paths, opsFor(calls, { install: () => ({ code: 1, out: "ERR_PNPM_FETCH" }) }), { ref: b });
    expect(failed).toMatchObject({ ok: false, step: "install" });
    expect(helpThroughLink().out).toBe("A\n");
  });

  it("refuses a commit that git does not know, and changes nothing", () => {
    commitCli('console.log("A");\n', "A");
    const result = deploy(paths, opsFor(newCalls()), { ref: "no-such-ref" });
    expect(result).toMatchObject({ ok: false, step: "ref" });
    expect(existsSync(currentLink(paths.releases))).toBe(false);
  });

  it("gives no change for the release that runs", () => {
    const a = commitCli('console.log("A");\n', "A");
    const calls = newCalls();
    deploy(paths, opsFor(calls), { ref: a });
    expect(deploy(paths, opsFor(calls), { ref: a })).toMatchObject({ ok: true, changed: false });
    expect(calls.installs).toHaveLength(1);
  });

  it("locks each release, so the worktree cleanup keeps its node_modules", () => {
    const a = commitCli('console.log("A");\n', "A");
    deploy(paths, opsFor(newCalls()), { ref: a });
    const listed = git(["worktree", "list", "--porcelain"]);
    expect(listed).toMatch(/locked headroom release/);
  });
});

/** The program that starts a CLI again and again until the stop file exists. It writes one JSON line for each start. */
const STARTER = `
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
const [cli, log, stop, every] = process.argv.slice(2);
while (!existsSync(stop)) {
  const run = spawnSync(process.execPath, ["--no-warnings", cli, "help"], { encoding: "utf8", windowsHide: true });
  appendFileSync(log, JSON.stringify({ code: run.status, out: run.stdout.trim() }) + "\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(every));
}
`;

interface Start {
  readonly code: number | null;
  readonly out: string;
}

describe("deploy: a CLI that starts through a whole deploy", () => {
  /** The install takes this time, so many starts occur while the new release has no packages. */
  const INSTALL_MS = 1_200;
  const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

  /** This function commits a CLI that imports the package `dep`, and the source of that package for the install. */
  const commitRelease = (version: number): string => {
    // Version 2 also imports a package that version 1 does not have.
    const names = version === 1 ? ["dep"] : ["dep", "extra"];
    rmSync(join(checkout, "vendor"), { recursive: true, force: true });
    for (const name of names) {
      mkdirSync(join(checkout, "vendor", name), { recursive: true });
      writeFileSync(join(checkout, "vendor", name, "package.json"), JSON.stringify({ name, version: `${version}.0.0`, type: "module", exports: "./index.js" }));
      writeFileSync(join(checkout, "vendor", name, "index.js"), `export const ${name} = ${version};\n`);
    }
    writeFileSync(join(checkout, "package.json"), '{ "type": "module" }');
    writeFileSync(join(checkout, ".gitignore"), "node_modules\n");
    const imports = names.map((name) => `import { ${name} } from "${name}";\n`).join("");
    // Release 2 needs version 2 of `dep`: a start with the old package fails.
    return commitCli(`${imports}if (dep !== ${version}) throw new Error("the wrong version of dep");\nconsole.log("release ${version}");\n`, `release ${version}`);
  };
  /** This function is the install of the fixture: it removes the old packages, waits, and puts the packages of the commit there. */
  const install = (folder: string, waitMs: number): ProgramResult => {
    rmSync(join(folder, "node_modules"), { recursive: true, force: true });
    pause(waitMs);
    cpSync(join(folder, "vendor"), join(folder, "node_modules"), { recursive: true });
    return OK;
  };
  /** This function does a change while another process starts the CLI again and again, and gives each start. */
  const startsDuring = async (cli: string, change: () => void): Promise<Start[]> => {
    const program = join(root, "starter.mjs");
    const log = join(root, "starts.log");
    const stop = join(root, "stop");
    writeFileSync(program, STARTER);
    const child = spawn(process.execPath, [program, cli, log, stop, "20"], { stdio: "ignore", windowsHide: true });
    const ended = once(child, "exit");
    try {
      // The change starts after the first start ended, and the program ends after one more start.
      while (!existsSync(log)) pause(20);
      change();
      pause(300);
    } finally {
      writeFileSync(stop, "");
      await ended;
    }
    return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Start);
  };

  it("has no failed start when the new commit changes a package and imports a new one", async () => {
    const calls = newCalls();
    const a = commitRelease(1);
    expect(deploy(paths, opsFor(calls, { install: (folder) => install(folder, 0) }), { ref: a })).toMatchObject({ ok: true });
    const b = commitRelease(2);
    const starts = await startsDuring(currentCli(paths.releases), () => {
      expect(deploy(paths, opsFor(calls, { install: (folder) => install(folder, INSTALL_MS) }), { ref: b })).toMatchObject({ ok: true, changed: true });
    });
    expect(starts.filter((each) => each.code !== 0)).toEqual([]);
    expect(starts.length).toBeGreaterThan(5);
    // Each start is of one full release, first of the old one and then of the new one.
    const seen = starts.map((each) => each.out);
    expect(new Set(seen)).toEqual(new Set(["release 1", "release 2"]));
    expect(seen).toEqual([...seen].sort());
  }, 60_000);

  it("has failed starts with the old way, a change in the checkout that the CLI runs from: thus the test above can fail", async () => {
    const a = commitRelease(1);
    const b = commitRelease(2);
    git(["checkout", "-q", a]);
    install(checkout, 0);
    const starts = await startsDuring(join(checkout, "packages", "daemon", "src", "cli.ts"), () => {
      git(["checkout", "-q", b]);
      install(checkout, INSTALL_MS);
    });
    expect(starts.some((each) => each.code !== 0)).toBe(true);
    expect(starts.at(-1)).toEqual({ code: 0, out: "release 2" });
  }, 60_000);
});

describe("deploy: the stores", () => {
  const makeStore = (file: string, version: number): void => {
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE leases (id TEXT PRIMARY KEY, mb INTEGER NOT NULL) STRICT");
    db.exec("INSERT INTO leases VALUES ('a', 100)");
    db.exec(`PRAGMA user_version = ${version}`);
    db.close();
  };

  it("keeps a full copy when a release migrates a store, and a rollback puts it back", () => {
    mkdirSync(join(root, "home"));
    const store = join(root, "home", "headroom.db");
    const starts = join(root, "home", "starts.db");
    makeStore(store, 3);
    makeStore(starts, 5);
    paths = { ...paths, stores: [{ kind: "store", path: store }, { kind: "start-log", path: starts }] };
    const a = commitCli('console.log("A");\n', "A");
    const calls = newCalls();
    const seen: string[][] = [];
    const first = deploy(paths, opsFor(calls, { storeCheck: (_, copies) => (seen.push(copies.map((copy) => copy.kind)), { code: 0, out: '{"store":3,"start-log":5}' }) }), { ref: a });
    expect(first.ok ? "" : first.message).toBe("");
    expect(first).toMatchObject({ ok: true, migrated: false });
    expect(seen).toEqual([["store", "start-log"]]);
    expect(readDeployState(paths.releases).releases[0]?.stores.every((each) => each.backup === null)).toBe(true);

    const b = commitCli('console.log("B");\n', "B");
    const result = deploy(paths, opsFor(calls, { storeCheck: () => ({ code: 0, out: 'migration log\n{"store":4,"start-log":5}' }) }), { ref: b });
    expect(result).toMatchObject({ ok: true, migrated: true });
    const record = readDeployState(paths.releases).releases.find((each) => each.sha === b);
    const migrated = record?.stores.find((each) => each.kind === "store");
    expect(migrated).toMatchObject({ before: 3, after: 4 });
    expect(migrated?.backup !== null && existsSync(migrated?.backup ?? "")).toBe(true);
    expect(record?.stores.find((each) => each.kind === "start-log")?.backup).toBeNull();

    // The new daemon migrates the store.
    const db = new DatabaseSync(store);
    db.exec("PRAGMA user_version = 4");
    db.close();
    const back = rollback(paths, opsFor(calls));
    expect(back).toMatchObject({ ok: true, migrated: true });
    expect(storeVersion(store)).toBe(3);
    expect(calls.stops).toHaveLength(1);
    expect(calls.starts).toHaveLength(1);
    expect(helpThroughLink().out).toBe("A\n");
    expect(readDeployState(paths.releases)).toMatchObject({ current: releaseDir(paths.releases, a), previous: releaseDir(paths.releases, b) });
  });

  it("refuses the switch when the release cannot open a copy of a store", () => {
    mkdirSync(join(root, "home"));
    const store = join(root, "home", "headroom.db");
    makeStore(store, 9);
    paths = { ...paths, stores: [{ kind: "store", path: store }] };
    const a = commitCli('console.log("A");\n', "A");
    const result = deploy(paths, opsFor(newCalls(), { storeCheck: () => ({ code: 1, out: "The headroom has the schema version 9, and this code knows only 8." }) }), { ref: a });
    expect(result).toMatchObject({ ok: false, step: "store" });
    expect(existsSync(currentLink(paths.releases))).toBe(false);
  });

  it("copies the schema of a store with no rows", () => {
    const store = join(root, "starts.db");
    makeStore(store, 7);
    const copy = join(root, "copy", "starts.db");
    copySchema(store, copy);
    expect(storeVersion(copy)).toBe(7);
    const db = new DatabaseSync(copy, { readOnly: true });
    expect((db.prepare("SELECT count(*) AS n FROM leases").get() as { n: number }).n).toBe(0);
    db.close();
  });
});

describe("deploy: the lines of the status", () => {
  it("gives the newest release first, with the marks of the current and the previous release", () => {
    let at = Date.UTC(2026, 11, 1);
    const ops = opsFor(newCalls(), { now: () => (at += 60_000) });
    const shas = ["A", "B", "C"].map((name) => commitCli(`console.log("${name}");\n`, name));
    for (const sha of shas) expect(deploy(paths, ops, { ref: sha }).ok).toBe(true);
    const lines = (): string[] =>
      deployStatusLines(readDeployState(paths.releases), currentLink(paths.releases), linkTarget(currentLink(paths.releases)))
        .filter((line) => line.startsWith("release:"))
        .map((line) => `${line.slice(10, 22)}${/ \(\w+\)$/.exec(line)?.[0] ?? ""}`);
    const [a, b, c] = shas.map((sha) => sha.slice(0, 12));
    expect(lines()).toEqual([`${c} (current)`, `${b} (previous)`, a]);
    // After a rollback, the mark follows the link, and the order stays.
    expect(rollback(paths, ops).ok).toBe(true);
    expect(lines()[1]).toBe(`${b} (current)`);
    expect(lines()[0]).not.toContain("(current)");
  });
});

describe("deploy: rollback and prune", () => {
  it("rolls back to the checkout after the first deploy", () => {
    const a = commitCli('console.log("A");\n', "A");
    deploy(paths, opsFor(newCalls()), { ref: a });
    expect(rollback(paths, opsFor(newCalls()))).toMatchObject({ ok: true, migrated: false });
    expect(linkIs(checkout)).toBe(true);
  });

  it("keeps the newest releases, the current release and the previous release", () => {
    const ops = opsFor(newCalls());
    const shas: string[] = [];
    for (let index = 0; index < RELEASES_KEPT + 2; index += 1) {
      const sha = commitCli(`console.log("${index}");\n`, `release ${index}`);
      shas.push(sha);
      expect(deploy(paths, ops, { ref: sha }).ok).toBe(true);
    }
    const kept = readDeployState(paths.releases).releases.map((record) => record.sha);
    expect(kept).toEqual(shas.slice(-RELEASES_KEPT));
    for (const sha of shas.slice(0, 2)) expect(existsSync(releaseDir(paths.releases, sha))).toBe(false);
    expect(git(["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(RELEASES_KEPT + 1);
  });
});

describe("the checks with the code of this repository", () => {
  const repository = join(import.meta.dirname, "..", "..", "..");

  it("loads the real CLI with help, with no daemon", () => {
    const result = smokeOf()(repository);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/headroom deploy/);
  });

  it("migrates new copies of the stores with the real Store and StartLogWriter", () => {
    const copies = [
      { kind: "store" as const, path: join(root, "check", "store.db") },
      { kind: "start-log" as const, path: join(root, "check", "start-log.db") },
    ];
    const result = storeCheckOf()(repository, copies);
    expect(result.code).toBe(0);
    const versions = JSON.parse(result.out.trim().split(/\r?\n/).at(-1) ?? "{}") as Record<string, number>;
    expect(versions["store"]).toBeGreaterThan(0);
    expect(versions["start-log"]).toBeGreaterThan(0);
    for (const copy of copies) expect(storeVersion(copy.path)).toBe(versions[copy.kind]);
  }, 60_000);
});

/** The thread that reads one file again and again until the stop. It counts the reads, and at its end it gives the count of each fault. */
const READER = `
const { readFileSync } = require("node:fs");
const { parentPort, workerData } = require("node:worker_threads");
const faults = {};
const [STOP, READS] = [0, 1];
while (Atomics.load(workerData.state, STOP) === 0) {
  let seen;
  try {
    seen = readFileSync(workerData.file, "utf8");
  } catch (error) {
    seen = error.code;
  }
  if (seen !== "one" && seen !== "two") faults[seen] = (faults[seen] ?? 0) + 1;
  if (Atomics.add(workerData.state, READS, 1) === 0) parentPort.postMessage("ready");
}
parentPort.postMessage(faults);
`;

/**
 * The failed reads that one test permits. A rename of a link has a race in Linux on ext4: a read that follows the old link at that
 * moment can fail. A probe on 2026-12-28 measured 1 failed read in 833,394 changes on ext4, and 0 in 1,252,407 on tmpfs. A link
 * that goes before the new one comes failed 478 to 1,497 reads in each of 12 runs with 300 changes.
 */
const RACE_READS = 3;

describe("pointLink", () => {
  it("has a target for the reads while the link changes 300 times or more", async () => {
    const folders = ["one", "two"].map((name) => join(root, name));
    for (const [index, folder] of folders.entries()) {
      mkdirSync(folder);
      writeFileSync(join(folder, "mark.txt"), ["one", "two"][index] ?? "");
    }
    const link = join(root, "current");
    pointLink(link, folders[0] ?? "");
    const [STOP, READS] = [0, 1];
    const state = new Int32Array(new SharedArrayBuffer(8));
    const reader = new Worker(READER, { eval: true, workerData: { file: join(link, "mark.txt"), state } });
    let changes = 0;
    try {
      await once(reader, "message");
      // The changes continue until the thread did 300 reads too, so a gap has many reads that can fall in it.
      while (changes < 300 || Atomics.load(state, READS) < 300) pointLink(link, folders[(changes += 1) % 2] ?? "");
    } finally {
      Atomics.store(state, STOP, 1);
    }
    const [faults] = (await once(reader, "message")) as [Record<string, number>];
    const { ENOENT: raced = 0, ...others } = faults;
    expect(others).toEqual({});
    expect(raced).toBeLessThanOrEqual(RACE_READS);
    expect(readFileSync(join(link, "mark.txt"), "utf8")).toBe(["one", "two"][changes % 2]);
  }, 60_000);

  it("points a link to a new folder, and refuses a real folder", () => {
    const one = join(root, "one");
    const two = join(root, "two");
    mkdirSync(one);
    mkdirSync(two);
    writeFileSync(join(two, "mark.txt"), "two");
    const link = join(root, "current");
    pointLink(link, one);
    pointLink(link, two);
    expect(readFileSync(join(link, "mark.txt"), "utf8")).toBe("two");
    expect(existsSync(join(two, "mark.txt"))).toBe(true);
    expect(() => pointLink(one, two)).toThrow(/is a folder, not a link/);
  });
});

describe("stableCli", () => {
  it("gives the path through the link for a CLI of the current release, and keeps other paths", () => {
    const a = commitCli('console.log("A");\n', "A");
    deploy(paths, opsFor(newCalls()), { ref: a });
    const real = join(releaseDir(paths.releases, a), "packages", "daemon", "src", "cli.ts");
    expect(stableCli(real)).toBe(currentCli(paths.releases));
    const other = join(checkout, "packages", "daemon", "src", "cli.ts");
    expect(stableCli(other)).toBe(other);
  });
});

describe("commandCmdFile", () => {
  it("starts the CLI with Windows separators and passes each argument", () => {
    expect(commandCmdFile("D:/git/tools-releases/current/packages/daemon/src/cli.ts")).toBe(
      '@echo off\r\nrem headroom: the memory and job broker of this computer. `headroom service command` writes this file.\r\nnode --title=headroom-cli "D:\\git\\tools-releases\\current\\packages\\daemon\\src\\cli.ts" %*\r\n',
    );
  });
});
