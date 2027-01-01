import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fullPlaces, gitTrees, linkedTrees, storeKey } from "./disk-places.ts";
import { namedRatio, NAMED_TARGET } from "./disk-change.ts";
import { runReport, type DiskReport, type Place } from "./disk-report.ts";

const MB = 1024 * 1024;
/** The full report is for a system with no change journal. */
const linux = process.platform === "linux";

let base = "";
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-places-")));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** This function writes a file of a size below the home folder of the fixture. */
function write(path: string, bytes: number): string {
  const file = join(base, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(bytes, 1));
  return file;
}

/** This function makes a worktree with its `.git` file. */
function worktree(path: string, repo: string): string {
  write(join(path, "src/a.ts"), 10);
  writeFileSync(join(base, path, ".git"), `gitdir: ${join(base, "git", repo)}/.git/worktrees/x\n`);
  return join(base, path);
}

const places = (holders: Parameters<typeof fullPlaces>[0]["holders"] = [], known: readonly Place[] = []): Place[] => fullPlaces({ known, home: base, gitRoot: join(base, "git"), mounts: [], holders });
const report = (minute: number, freeMb: number, before: DiskReport | null, list: readonly Place[]): Promise<DiskReport> =>
  runReport({ mode: "full", drive: null, places: list, drives: [{ mount: "/", freeMb, totalMb: 100_000 }], deepRoots: [], now: () => minute * 60_000, before });
const item = (from: DiskReport, id: string) => from.items.find((each) => each.id === id);

describe.runIf(linux)("the places of the full report (H72)", () => {
  it("finds each worktree and each checkout, also below a folder of a branch name, and looks inside none", () => {
    mkdirSync(join(base, "git/app/.git"), { recursive: true });
    worktree("git/app-wt/one", "app");
    worktree("git/app-wt/feat/two", "app");
    worktree("git/app-wt/one/inner", "app");
    worktree("git/app-wt/node_modules/three", "app");
    mkdirSync(join(base, "git/notes"));
    symlinkSync(join(base, "git/app"), join(base, "git/link"));
    const found = gitTrees(join(base, "git")).map((tree) => [tree.path.slice(base.length), tree.kind, tree.repo]);
    expect(found.sort()).toEqual([["/git/app", "checkout", "app"], ["/git/app-wt/feat/two", "worktree", "app"], ["/git/app-wt/one", "worktree", "app"]]);
  });

  it("gives each worktree the holder of its last job, or its repository, and sizes no folder two times", () => {
    const one = worktree("git/app-wt/one", "app");
    const two = worktree("git/app-wt/two", "app");
    write(".npm/a.bin", 10);
    write("scratch/b.bin", 10);
    const list = places([{ folder: join(one, "packages/x"), holder: "session:one", at: 5 }], [{ id: "npm-cache", label: "npm cache", paths: [join(base, ".npm")], class: "ask" }]);
    expect(list.map((place) => [place.id, place.owner])).toEqual([
      ["npm-cache", undefined],
      [`worktree:${one}`, "session:one"],
      [`worktree:${two}`, "repository app"],
      [`folder:${join(base, "git")}`, undefined],
      [`folder:${join(base, "scratch")}`, undefined],
      [`folder:${base}`, undefined],
    ]);
    expect([...(list.find((place) => place.id === `folder:${join(base, "git")}`)?.skip ?? [])]).toEqual([one, two]);
    expect([...(list.at(-1)?.skip ?? [])].sort()).toEqual([".npm", "git", "scratch"].map((name) => join(base, name)));
  });

  it("names the owner of at least 90 % of a growth in worktrees, caches, new folders and small files", async () => {
    const tree = worktree("git/app-wt/one", "app");
    write(".npm/a.bin", MB);
    const before = await report(1, 50_000, null, places());
    write("git/app-wt/one/data.bin", 6 * MB);
    worktree("git/app-wt/new", "app");
    write("git/app-wt/new/big.bin", 4 * MB);
    write("scratch/trace.bin", 3 * MB);
    // 800 files of 10 bytes use 800 blocks of the drive: about 3 MB, and not 8 KB.
    for (let n = 0; n < 800; n += 1) write(`small/${n % 20}/${n}`, 10);
    const walked = await report(2, 50_000, before, places([{ folder: tree, holder: "session:one", at: 1 }]));
    const grown = walked.summary.change?.drives[0]?.places.reduce((sum, place) => sum + place.mb, 0) ?? 0;
    // The drive of the fixture loses what the file system gave to the files.
    const after = await report(2, 50_000 - 17, before, places([{ folder: tree, holder: "session:one", at: 1 }]));
    const [drive] = after.summary.change?.drives ?? [];
    expect(grown).toBeGreaterThan(15.5);
    expect(grown).toBeLessThan(17);
    expect(namedRatio(drive ?? { places: [], unexplainedMb: 1 })).toBeGreaterThanOrEqual(NAMED_TARGET);
    expect(drive?.owners?.map((each) => each.owner).sort()).toEqual(["folder ~/scratch", "folder ~/small", "repository app", "session:one"]);
    expect(drive?.owners?.[0]?.owner).toBe("session:one");
  });

  it("reads the .pnpm folder of a tree again only after an install", async () => {
    const tree = worktree("git/app-wt/one", "app");
    const id = `worktree:${tree}`;
    const lock = write("git/app-wt/one/node_modules/.pnpm/lock.yaml", 100);
    write("git/app-wt/one/node_modules/.pnpm/dep/a.bin", 2 * MB);
    const first = await report(1, 1000, null, places());
    expect(item(first, id)?.store).toMatchObject({ key: storeKey(dirname(lock)), files: 2 });
    // With no install, the report keeps the size of the folder, and it still reads the other files of the tree.
    write("git/app-wt/one/node_modules/.pnpm/dep/b.bin", MB);
    write("git/app-wt/one/other.bin", MB);
    const second = await report(2, 1000, first, places());
    expect((item(second, id)?.diskMb ?? 0) - (item(first, id)?.diskMb ?? 0)).toBeCloseTo(1, 1);
    expect(item(second, id)?.store).toEqual(item(first, id)?.store);
    writeFileSync(lock, "lockfileVersion: 9\n");
    const third = await report(3, 1000, second, places());
    expect((item(third, id)?.diskMb ?? 0) - (item(second, id)?.diskMb ?? 0)).toBeCloseTo(1, 1);
    rmSync(lock);
    expect(item(await report(4, 1000, third, places()), id)?.store).toBeUndefined();
  });

  it("counts a link to the pnpm store in the store only", async () => {
    const known: Place[] = [{ id: "pnpm-store", label: "store", paths: [join(base, "store")], class: "clean" }];
    const shared = write("store/v11/a.bin", 5 * MB);
    const tree = worktree("git/app-wt/one", "app");
    mkdirSync(join(tree, "node_modules/.pnpm"), { recursive: true });
    linkSync(shared, join(tree, "node_modules/.pnpm/a.bin"));
    const made = await report(1, 1000, null, places([], known));
    expect(item(made, "pnpm-store")?.diskMb).toBeGreaterThanOrEqual(5);
    expect(item(made, `worktree:${tree}`)?.diskMb).toBeLessThan(0.1);
  });

  it("counts the store of a checkout one time, and a file that is a place one time", async () => {
    mkdirSync(join(base, "git/app/.git"), { recursive: true });
    write("git/app/node_modules/.pnpm/lock.yaml", 100);
    write("git/app/node_modules/.pnpm/dep/a.bin", 2 * MB);
    const trace = write("jobs/trace.bin", 3 * MB);
    const known: Place[] = [
      { id: "node_modules:app", label: "modules", paths: [join(base, "git/app/node_modules")], class: "ask" },
      { id: "job-temp:other", label: "other", paths: [trace], class: "ask" },
    ];
    const made = await report(1, 1000, null, places([], known));
    expect(item(made, "node_modules:app")).toMatchObject({ owner: "repository app" });
    expect(item(made, "node_modules:app")?.diskMb).toBeCloseTo(2, 1);
    expect(item(made, `checkout:${join(base, "git/app")}`)?.diskMb).toBeLessThan(0.1);
    expect(item(made, `folder:${join(base, "jobs")}`)?.diskMb).toBeLessThan(0.1);
    expect(made.items.reduce((sum, each) => sum + (each.diskMb ?? 0), 0)).toBeCloseTo(5, 0);
  });

  it("does not count the store of another tree behind a link", async () => {
    const one = worktree("git/app-wt/one", "app");
    const two = worktree("git/app-wt/two", "app");
    write("git/app-wt/one/node_modules/.pnpm/lock.yaml", 100);
    write("git/app-wt/one/node_modules/.pnpm/a.bin", 2 * MB);
    symlinkSync(join(one, "node_modules"), join(two, "node_modules"));
    const made = await report(1, 1000, null, places());
    expect(item(made, `worktree:${one}`)?.diskMb).toBeCloseTo(2, 1);
    expect(item(made, `worktree:${two}`)?.diskMb).toBeLessThan(0.1);
  });

  it("finds a worktree inside a checkout, and the trees of a registered repository outside the folder of the repositories", () => {
    for (const [main, tree] of [["git/app", "git/app/.claude/worktrees/x"], ["work/lib", "far/lib-x"]] as const) {
      worktree(tree, "app");
      write(join(main, ".git/worktrees/x/gitdir"), 0);
      writeFileSync(join(base, main, ".git/worktrees/x/gitdir"), `${join(base, tree)}/.git\n`);
      write(join(main, ".git/worktrees/gone/gitdir"), 3);
    }
    expect(linkedTrees(join(base, "git/app")).map((each) => each.path)).toEqual([join(base, "git/app/.claude/worktrees/x")]);
    const inner = join(base, "git/app/.claude/worktrees/x");
    const list = fullPlaces({ known: [], home: base, gitRoot: join(base, "git"), checkouts: [join(base, "work/lib")], mounts: [], holders: [{ folder: inner, holder: "session:x", at: 1 }] });
    const owners = new Map(list.map((place) => [place.id, place.owner]));
    expect(owners.get(`worktree:${inner}`)).toBe("session:x");
    expect(owners.get(`checkout:${join(base, "work/lib")}`)).toBe("repository lib");
    expect(owners.has(`worktree:${join(base, "far/lib-x")}`)).toBe(true);
    expect([...(list.find((place) => place.id === `checkout:${join(base, "git/app")}`)?.skip ?? [])]).toEqual([inner]);
  });

  it("waits for the gate before each place, and the wait uses no time of the report", async () => {
    write("a/a.bin", MB);
    write("b/b.bin", MB);
    let [clock, waits] = [0, 0];
    const gate = (): Promise<void> => ((waits += 1), (clock += 1_000_000), Promise.resolve());
    const made = await runReport({ mode: "full", drive: null, places: places(), drives: [], deepRoots: [], now: () => clock, budgetMs: 10, gate });
    expect(waits).toBe(made.items.length);
    expect(made.items.filter((each) => each.partial)).toEqual([]);
  });

  it("sizes each place to its end, so a run with no time left gives true sizes and partial marks", async () => {
    write("a/a.bin", MB);
    write("b/b.bin", MB);
    let clock = 0;
    const run = (budgetMs: number): Promise<DiskReport> => ((clock = 0), runReport({ mode: "full", drive: null, places: places(), drives: [], deepRoots: [], now: () => (clock += 1), budgetMs }));
    // Each read of the clock adds 1, so the run with enough time tells the budget that stops in the middle.
    expect((await run(1_000_000)).items.some((each) => each.partial)).toBe(false);
    const made = await run(Math.floor(clock / 2));
    expect(made.items.some((each) => each.partial)).toBe(true);
    const sized = made.items.filter((one) => !one.partial && one.label.startsWith("folder ~/"));
    expect(sized.length).toBeGreaterThan(0);
    for (const each of sized) expect(each.diskMb).toBeCloseTo(1, 1);
  });

  const paths = fc.uniqueArray(fc.array(fc.constantFrom("a", "b", "c"), { minLength: 1, maxLength: 4 }).map((parts) => `/${parts.join("/")}`), { minLength: 1, maxLength: 12 });
  const leavesOut = (list: readonly string[]): void => {
    const known = list.map((path): Place => ({ id: path, label: path, paths: [path], class: "ask" }));
    const skips = new Map(fullPlaces({ known, home: join(homedir(), "absent-home"), gitRoot: null, mounts: [], holders: [] }).map((place) => [place.paths[0] ?? "", place.skip ?? new Set<string>()]));
    for (const path of list) {
      const above = list.filter((each) => path.startsWith(`${each}/`)).sort((a, b) => b.length - a.length)[0];
      const leftOutBy = list.filter((each) => skips.get(each)?.has(path));
      expect(leftOutBy).toEqual(above === undefined ? [] : [above]);
    }
  };
  it("leaves out each place inside another place, at the nearest place above it", () => {
    fc.assert(fc.property(paths, leavesOut), { seed: 72, numRuns: 200 });
  });
});

describe("the store key", () => {
  it("gives no key for a folder with no record of an install", () => {
    expect(storeKey(join(base, "absent"))).toBeNull();
    const lock = write("lock.yaml", 4);
    expect(storeKey(base)).toContain(":4:");
    expect(readFileSync(lock)).toHaveLength(4);
  });
});
