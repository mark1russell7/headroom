import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sha256Hex } from "@mark1russell7/rigor-generators";
import { afterEach, describe, expect, it } from "vitest";
import { countPackages, filterOf, jobFolder, jobKey, keyOfRun, kindOf, memoryAutoLine, NO_FACTS, normalizeCommand, readFacts, testSetOf, type FolderFacts } from "./job-key.ts";

describe("kindOf (H78)", () => {
  it.each([
    // Package managers
    ["pnpm install", "install"],
    ["pnpm i --frozen-lockfile", "install"],
    ["npm ci", "install"],
    ["yarn", "install"],
    ["pnpm add -D vitest", "install"],
    ["pnpm test", "test"],
    ["npm test", "test"],
    ["pnpm run test:unit", "test"],
    ["npm run build", "build"],
    ["bun run build", "build"],
    ["npm run typecheck", "typecheck"],
    ["pnpm typecheck", "typecheck"],
    ["pnpm -r typecheck", "typecheck"],
    ["pnpm -w lint:ste", "lint"],
    ["pnpm vitest run", "test"],
    ["pnpm tsc --noEmit", "typecheck"],
    ["pnpm --filter @headroom/core exec vitest run src/a.test.ts", "test"],
    ["pnpm --filter ./packages/x build", "build"],
    ["npm exec -- eslint .", "lint"],
    ["npm run start", "other"],
    // Runners and programs
    ["npx tsc --noEmit", "typecheck"],
    ["vite build", "build"],
    ["vite", "other"],
    ["next build", "build"],
    ["tsup", "build"],
    ["eslint .", "lint"],
    ["prettier --check .", "lint"],
    ["git status", "git"],
    // A git push, before the kind other
    ["git push", "push"],
    ["git push -u origin feature", "push"],
    ["git -C ../shop push origin HEAD:main", "push"],
    ["git -c core.hooksPath=hooks --no-pager -C ../shop push", "push"],
    ["/usr/bin/git push", "push"],
    ["git.exe push", "push"],
    ["git add . && git commit -m x && git push", "push"],
    ['sh -c "cd ../shop && git push"', "push"],
    ["pnpm test && git push", "test"],
    ["git -C push status", "git"],
    ["git stash push", "git"],
    ["git subtree push --prefix docs origin pages", "other"],
    ["git log push", "git"],
    // Node.js
    ["node --test src/", "test"],
    ["node --experimental-strip-types --test", "test"],
    ["node node_modules/vitest/vitest.mjs run", "test"],
    ["node ./node_modules/.bin/tsc -p .", "typecheck"],
    ["node ../../node_modules/typescript/bin/tsc -p .", "typecheck"],
    ["node node_modules/@biomejs/biome/bin/biome check", "lint"],
    ["node scripts/gen.mjs", "other"],
    ["node -e console.log(1)", "other"],
    // Browser tests take the classifier of the browser slot
    ["npx playwright test e2e/x.spec.ts", "browser"],
    ["docker compose up -d && npx playwright test", "browser"],
    ["docker compose up -d && pnpm exec vitest run", "test"],
    ["pnpm exec vitest run e2e", "test"],
    ["pnpm exec vitest run --browser e2e", "browser"],
    // Shells, folders, variables and wrappers
    ['sh -c "pnpm build && pnpm test"', "build"],
    ['cmd /c "pnpm lint"', "lint"],
    ['pwsh -NoProfile -Command "pnpm typecheck"', "typecheck"],
    ["cd packages/core && pnpm exec vitest run", "test"],
    ["pnpm install && pnpm test", "test"],
    ["CI=1 timeout 280 pnpm test", "test"],
    ["cross-env NODE_ENV=production webpack", "build"],
    ["c8 vitest run", "test"],
    // Job names of one word
    ["h78-typecheck", "typecheck"],
    ["alerts-sources-test", "test"],
    ["lint2", "lint"],
    ["e2e", "browser"],
    ["nightly", "other"],
  ])("%s is %s", (text, kind) => {
    expect(kindOf(text)).toBe(kind);
  });
});

describe("filterOf (H78)", () => {
  it("gives the sorted filters of pnpm and the workspaces of npm, or null", () => {
    expect(filterOf("pnpm --filter @headroom/daemon --filter @headroom/core test")).toBe("@headroom/core @headroom/daemon");
    expect(filterOf("pnpm -F b -F=a test")).toBe("a b");
    expect(filterOf("CI=1 pnpm --filter x test")).toBe("x");
    expect(filterOf("npm run build --workspace=packages/x")).toBe("packages/x");
    expect(filterOf("npm -w a test")).toBe("a");
    // For pnpm, -w is the workspace root and has no value.
    expect(filterOf("pnpm -w lint")).toBeNull();
    expect(filterOf("pnpm test")).toBeNull();
    expect(filterOf('sh -c "pnpm --filter y build && pnpm --filter x test"')).toBe("x y");
  });
});

describe("normalizeCommand (H78)", () => {
  it("gives one text for the runs of a command from two worktrees or two temporary folders", () => {
    expect(normalizeCommand("node D:\\git\\a\\scripts\\gen.mjs")).toBe("node <abs>/gen.mjs");
    expect(normalizeCommand("node D:/git/b/scripts/gen.mjs")).toBe("node <abs>/gen.mjs");
    expect(normalizeCommand("vitest run C:/Users/x/AppData/Local/Temp/abc/t.test.ts")).toBe("vitest run <tmp>/t.test.ts");
    expect(normalizeCommand("sh /tmp/x/run.sh")).toBe("sh <tmp>/run.sh");
  });

  it("replaces ids, keeps relative paths, and collapses the spaces", () => {
    expect(normalizeCommand("git show 3fa9c2e1b")).toBe("git show <id>");
    expect(normalizeCommand("headroom cancel 1ea5c2dd-1111-2222-3333-444455556666")).toBe("headroom cancel <id>");
    expect(normalizeCommand("pnpm   exec vitest run src/a.test.ts")).toBe("pnpm exec vitest run src/a.test.ts");
    expect(normalizeCommand(`echo ${"x".repeat(600)}`)).toHaveLength(500);
  });
});

describe("jobFolder (H78)", () => {
  it("takes a leading cd, then -C, --dir or --prefix, else the current folder", () => {
    const cwd = resolve(tmpdir(), "headroom-folder");
    expect(jobFolder(["sh", "-c", "cd packages/core && pnpm test"], cwd)).toBe(resolve(cwd, "packages/core"));
    expect(jobFolder(["pnpm", "-C", "packages/x", "test"], cwd)).toBe(resolve(cwd, "packages/x"));
    expect(jobFolder(["npm", "--prefix=app", "test"], cwd)).toBe(resolve(cwd, "app"));
    expect(jobFolder(["pnpm", "test"], cwd)).toBe(cwd);
  });
});

/** A lockfile of pnpm with two packages. */
const PNPM_LOCK = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      a:
        specifier: ^1.0.0

packages:

  a@1.0.0:
    resolution: {integrity: sha512-x}

  '@b/c@2.0.0':
    resolution: {integrity: sha512-y}

snapshots:

  a@1.0.0: {}
`;

describe("countPackages (H78)", () => {
  it("counts the packages of a lockfile of pnpm or npm, or gives null with no packages section", () => {
    expect(countPackages("pnpm-lock.yaml", PNPM_LOCK)).toBe(2);
    expect(countPackages("pnpm-lock.yaml", "lockfileVersion: '9.0'\n")).toBeNull();
    expect(countPackages("package-lock.json", JSON.stringify({ packages: { "": {}, "node_modules/a": {}, "node_modules/b": {} } }))).toBe(2);
    expect(countPackages("package-lock.json", JSON.stringify({ dependencies: { a: {}, b: {}, c: {} } }))).toBe(3);
    expect(countPackages("package-lock.json", "{}")).toBeNull();
  });
});

describe("readFacts and keyOfRun (H78)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** This function makes a repository `shop` with a lockfile, a package and a worktree `feature` of it. */
  function repos(): { shop: string; feature: string } {
    const dir = mkdtempSync(join(tmpdir(), "headroom-key-"));
    dirs.push(dir);
    const shop = join(dir, "shop");
    mkdirSync(join(shop, ".git", "worktrees", "feature"), { recursive: true });
    mkdirSync(join(shop, "packages", "core"), { recursive: true });
    mkdirSync(join(shop, "node_modules"));
    writeFileSync(join(shop, "pnpm-lock.yaml"), PNPM_LOCK);
    writeFileSync(join(shop, "package.json"), "{}");
    writeFileSync(join(shop, "packages", "core", "package.json"), "{}");
    const feature = join(dir, "worktrees", "feature");
    mkdirSync(feature, { recursive: true });
    writeFileSync(join(feature, ".git"), `gitdir: ${join(shop, ".git", "worktrees", "feature")}\n`);
    return { shop, feature };
  }

  it("reads the repo, the lockfile, its packages, the warm state and the package folder", () => {
    const { shop } = repos();
    expect(readFacts(join(shop, "packages", "core"))).toEqual({
      repo: "shop",
      lock: sha256Hex(PNPM_LOCK).slice(0, 16),
      packages: 2,
      warm: true,
      folder: "packages/core",
    });
    expect(readFacts(shop)).toMatchObject({ repo: "shop", folder: "." });
  });

  it("gives the main repository of a worktree, and a worktree with no lockfile and no node_modules", () => {
    const { feature } = repos();
    expect(readFacts(feature)).toEqual({ repo: "shop", lock: null, packages: null, warm: false, folder: null });
  });

  it("gives the key of a command of headroom run from its folder", () => {
    const { shop } = repos();
    // The path of a tool counts for the folder of the command: `--dir` changes it.
    const tool = join(shop, "node_modules", ".bin", "tsc");
    expect(keyOfRun([tool, "--noEmit"], shop)?.command).toBe(keyOfRun(["tsc", "--noEmit"], shop)?.command);
    expect(keyOfRun([tool, "--noEmit"], dirname(shop))?.command).not.toBe(keyOfRun(["tsc", "--noEmit"], dirname(shop))?.command);
    expect(keyOfRun(["sh", "-c", "cd packages/core && pnpm test"], shop)).toEqual({
      kind: "test",
      repo: "shop",
      lock: sha256Hex(PNPM_LOCK).slice(0, 16),
      filter: "packages/core",
      warm: true,
      packages: 2,
      command: "sh -c cd packages/core && pnpm test",
      testSet: testSetOf("sh -c cd packages/core && pnpm test", "packages/core", process.env),
    });
  });
});

describe("jobKey (H78)", () => {
  const facts: FolderFacts = { repo: "shop", lock: "0123456789abcdef", packages: 900, warm: false, folder: "packages/core" };

  it("takes the filter of the command before the package folder", () => {
    expect(jobKey(["pnpm", "--filter", "x", "test"], facts)).toMatchObject({ kind: "test", filter: "x" });
    expect(jobKey(["pnpm", "test"], facts)).toEqual({ kind: "test", repo: "shop", lock: "0123456789abcdef", filter: "packages/core", warm: false, packages: 900, command: "pnpm test", testSet: testSetOf("pnpm test", "packages/core", {}) });
  });

  it("gives one key to the pushes of a repository, from each package folder", () => {
    const push = { kind: "push", repo: "shop", lock: "0123456789abcdef", filter: null };
    expect(jobKey(["git", "push"], facts)).toMatchObject(push);
    expect(jobKey(["git", "-C", "../..", "push", "origin", "x"], { ...facts, folder: "." })).toMatchObject(push);
  });

  it("gives a key with null facts for a folder with no repository", () => {
    expect(jobKey(["pnpm", "install"], NO_FACTS)).toEqual({ kind: "install", repo: null, lock: null, filter: null, warm: null, packages: null, command: "pnpm.install" });
  });
});

describe("the set of tests of a key", () => {
  const facts: FolderFacts = { repo: "shop", lock: null, packages: null, warm: true, folder: "packages/core" };
  const setOf = (argv: readonly string[], env: Record<string, string> = {}, from: FolderFacts = facts) => jobKey(argv, from, undefined, env).testSet;
  const one = ["npx", "vitest", "run", "src/a.test.ts"];

  it("changes with the files, the package and the variables that select tests", () => {
    const marks = [
      setOf(one),
      setOf([...one, "src/b.test.ts"]),
      setOf(["npx", "vitest", "run"]),
      setOf(one, {}, { ...facts, folder: "packages/site" }),
      setOf(one, { SHOP_SPAWN_HEAVY: "1" }),
      setOf(one, { CI_TEST_SHARD: "1/3" }),
      setOf(one, { CI_TEST_SHARD: "2/3" }),
    ];
    for (const mark of marks) expect(mark).toMatch(/^[0-9a-f]{16}$/);
    expect(new Set(marks).size).toBe(marks.length);
  });

  it("stays the same for another order of the files, another worktree and another variable", () => {
    const two = setOf([...one, "src/b.test.ts"]);
    expect(setOf(["npx", "vitest", "run", "src/b.test.ts", "src/a.test.ts"])).toBe(two);
    expect(setOf([...one, "src/b.test.ts"], { PATH: "/bin", SHOP_SPAWN_HEAVY: "" })).toBe(two);
    expect(setOf(["npx", "vitest", "run", "/work/one/a.test.ts"])).toBe(setOf(["npx", "vitest", "run", "/work/two/a.test.ts"]));
  });

  it("reads the whole command, also past the 500 characters of the stored text", () => {
    const many = Array.from({ length: 60 }, (_, index) => `src/part-${index}.test.ts`);
    const [short, long] = [jobKey(["vitest", "run", ...many], facts), jobKey(["vitest", "run", ...many, "src/last.test.ts"], facts)];
    expect(long.command).toBe(short.command);
    expect(long.testSet).not.toBe(short.testSet);
  });

  it("is on the jobs that run tests only", () => {
    expect(setOf(["pnpm", "playwright", "test"])).toMatch(/^[0-9a-f]{16}$/);
    for (const argv of [["pnpm", "build"], ["pnpm", "typecheck"], ["git", "push"]]) expect(jobKey(argv, facts, undefined, { SHOP_SPAWN_HEAVY: "1" })).not.toHaveProperty("testSet");
  });
});

describe("memoryAutoLine (H78)", () => {
  const mb = (value: number): string => `${value} MB`;
  const key = jobKey(["pnpm", "test"], NO_FACTS);

  it("says no read at the rung none", () => {
    expect(memoryAutoLine(null, null, 1024, mb)).toBe("headroom: --mem auto gives 1024 MB: no read, because no run of this job has a peak yet.");
    expect(memoryAutoLine({ memoryMb: null, runs: 0, peakMb: null, rung: "none" }, key, 1024, mb)).toBe(
      "headroom: --mem auto gives 1024 MB: no read, because no run of this job, its key or its kind (test) has a peak yet.",
    );
  });

  it("names the rung and the count of runs", () => {
    expect(memoryAutoLine({ memoryMb: 832, runs: 2, peakMb: 600, rung: "key" }, key, 1024, mb)).toBe(
      "headroom: --mem auto gives 832 MB, at the rung key: the peaks of 2 runs of the same key (kind, repository, lockfile and package) (the highest 600 MB).",
    );
    expect(memoryAutoLine({ memoryMb: 512, runs: 50, peakMb: 900, rung: "kind" }, key, 1024, mb)).toBe(
      "headroom: --mem auto gives 512 MB, at the rung kind: the peaks of 50 runs of the kind test (the highest 900 MB).",
    );
  });

  it("names the floor of the command when the floor gives the amount (H215)", () => {
    const floor = { floorMb: 884, run: { id: "abcdef01", job: "visuals bundle", holder: "visuals", peakMb: 803, endedAt: 0 } };
    expect(memoryAutoLine({ memoryMb: 884, runs: 9, peakMb: 803, rung: "key", floor }, key, 1024, mb)).toBe(
      "headroom: --mem auto gives 884 MB: the floor of this command, the peak of its last run (803 MB, job visuals bundle) times 1.1.",
    );
    // The ladder gives more than the floor: the line names the rung.
    expect(memoryAutoLine({ memoryMb: 1011, runs: 1, peakMb: 803, rung: "key", floor }, key, 1024, mb)).toContain("at the rung key");
  });

  it("gives the rung job for a daemon before H78, which sends no rung", () => {
    expect(memoryAutoLine({ memoryMb: 1152, runs: 1, peakMb: 900 } as never, null, 1024, mb)).toBe(
      "headroom: --mem auto gives 1152 MB, at the rung job: the peaks of 1 run of this job (the highest 900 MB).",
    );
  });
});

describe("the light kinds (H222)", () => {
  it.each([
    ["git commit -m a", "git"],
    ["git -C /srv/app log --oneline", "git"],
    ["gh pr view 12 --json state", "git"],
    ['cd app && git add . && git commit -m "a; b | pnpm test"', "git"],
    ["git log | head -5", "git"],
    ["grep -r x src | wc -l", "read"],
    ["rg --json x 2>&1", "read"],
    ["cat a.txt", "read"],
    // A push can start the checks of its hook, and these commands of git move a large pack.
    ["git push origin main", "push"],
    ["git gc", "other"],
    // One program that is not light makes the line not light.
    ["git pull && node tool.mjs", "other"],
    ["git add .\npnpm test", "other"],
    ["cat list | xargs node", "other"],
    ["git commit -m $(make text)", "other"],
    ["git pull && pnpm test", "test"],
    ["echo done", "other"],
  ])("gives %j the kind %s", (text, kind) => {
    expect(kindOf(text)).toBe(kind);
  });

  it("reads the words of a command with no shell, so the text of a message does not count", () => {
    expect(jobKey(["git", "commit", "-m", "run pnpm test; then build"], NO_FACTS).kind).toBe("git");
    expect(jobKey(["pnpm", "test"], NO_FACTS).kind).toBe("test");
    expect(jobKey(["git log | head"], NO_FACTS).kind).toBe("git");
  });
});
