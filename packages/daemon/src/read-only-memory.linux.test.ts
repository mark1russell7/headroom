import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { COMPILE_CACHE_DIR, compileCacheLines } from "./compile-cache.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";
import { SMALL_HEAP_OPTION, withSmallHeap, type HeapProcess } from "./small-heap.ts";

const source = import.meta.dirname;
const cli = join(source, "cli.ts");
const cache = join(source, "..", "..", "..", ...COMPILE_CACHE_DIR);

/**
 * The private memory of the read-only daemon after its start, in MB. It was 127 MB with the modules of the full daemon. It is
 * 110 MB without these modules, and 83 MB with the small heap too. The gate fails when one of the two parts goes.
 */
const PRIVATE_BUDGET_MB = 100;

const dirs: string[] = [];
let daemon: TestDaemon | null = null;

const folder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "headroom-start-"));
  dirs.push(dir);
  return dir;
};

afterEach(async () => {
  await daemon?.stop();
  daemon = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** This function gives the files of the daemon that a module loads at its start: its static imports, and their static imports. */
function loadedWith(entry: string): Set<string> {
  const found = new Set<string>();
  const visit = (file: string): void => {
    const name = relative(source, file);
    if (found.has(name)) return;
    found.add(name);
    const text = readFileSync(file, "utf8");
    for (const [, target] of text.matchAll(/^(?:import(?! type)|export)[^;]*? from "(\.[^"]+)";$|^import "(\.[^"]+)";$/gm)) if (target !== undefined) visit(join(dirname(file), target));
  };
  visit(join(source, entry));
  return found;
}

/** This function gives the time of the last change of each entry of a compile cache. */
function entries(cache: string): Map<string, number> {
  const files = readdirSync(cache, { recursive: true, encoding: "utf8" });
  return new Map(files.map((file) => [file, statSync(join(cache, file))] as const).flatMap(([file, stat]) => (stat.isFile() ? [[file, stat.mtimeMs] as const] : [])));
}

/** A module that writes the folder of the compile cache of a process to its error output, at the end of the process. */
const TELL_CACHE = 'data:text/javascript,import { getCompileCacheDir } from "node:module"; process.on("exit", () => console.error("cache:", getCompileCacheDir()));';

/** This function runs `headroom help` in an environment with no coverage. */
const help = (env: NodeJS.ProcessEnv = {}): { stdout: string; stderr: string } =>
  spawnSync(process.execPath, ["--import", TELL_CACHE, cli, "help"], { env: { ...process.env, NODE_V8_COVERAGE: undefined, HEADROOM_HOME: folder(), ...env }, encoding: "utf8" });

describe("the modules of a start", () => {
  it("loads no command before the compile cache is on", () => {
    expect([...loadedWith("cli.ts")].sort()).toEqual(["cli.ts", "compile-cache.ts", "small-heap.ts"]);
  });

  it("loads no module of the full daemon for the read-only daemon, and none for a command of a client", () => {
    const readOnly = loadedWith("read-only-cli.ts");
    // The walk reads the real imports: the parts that the read-only daemon needs are in it.
    expect(readOnly).toContain("serve-parts.ts");
    expect(readOnly).toContain("tailnet.ts");
    for (const each of ["daemon.ts", "commands.ts", "reports.ts", "worktree-cli.ts", "mcp-face.ts"]) expect(readOnly).not.toContain(each);
    expect(loadedWith("commands.ts")).toContain("client.ts");
    expect(loadedWith("commands.ts")).not.toContain("daemon.ts");
  });
});

describe("the compile cache", () => {
  it("keeps the compiled modules in the checkout", () => {
    const run = help();
    expect(run.stdout).toContain("headroom: the memory and job broker of this computer");
    expect(run.stderr).toContain(`cache: ${cache}`);
    expect(entries(cache).size).toBeGreaterThan(100);
  });

  it("compiles each module one time: a second start writes no entry again", () => {
    // An own folder, because another test can write in the cache of the checkout at the same time.
    const own = { NODE_COMPILE_CACHE: folder() };
    help(own);
    const first = entries(own.NODE_COMPILE_CACHE);
    expect(first.size).toBeGreaterThan(100);
    help(own);
    expect(entries(own.NODE_COMPILE_CACHE)).toEqual(first);
  });

  it("starts with no cache when the folder is bad, and gives the reason to the log of the daemon", () => {
    const checkout = folder();
    // A file in the place of the folder: Node cannot make the cache.
    writeFileSync(join(checkout, "node_modules"), "");
    const script = `import { compileCacheLines, useCompileCache } from ${JSON.stringify(pathToFileURL(join(source, "compile-cache.ts")).href)}; useCompileCache(${JSON.stringify(checkout)}, {}); console.log(JSON.stringify(compileCacheLines()));`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual([expect.stringMatching(/^headroom has no compile cache, so each start takes more time and memory: .+\.$/)]);
    expect(compileCacheLines(null)).toEqual([]);
  });
});

describe("the small heap", () => {
  /** This function gives the call that replaces the process, or null when nothing replaces it. */
  const replaced = (change: Partial<HeapProcess>): readonly unknown[] | null => {
    let call: readonly unknown[] | null = null;
    withSmallHeap({ platform: "linux", execPath: "/n/node", execArgv: ["--title=headroom-daemon"], argv: ["/n/node", "/h/cli.ts", "serve", "--read-only"], env: { A: "1" }, execve: (...args) => (call = args), ...change });
    return call;
  };

  it("replaces the process one time, with its options, its arguments and its environment", () => {
    expect(replaced({})).toEqual(["/n/node", ["/n/node", "--title=headroom-daemon", SMALL_HEAP_OPTION, "/h/cli.ts", "serve", "--read-only"], { A: "1" }]);
    expect(replaced({ execArgv: [SMALL_HEAP_OPTION] })).toBeNull();
  });

  it("keeps a size that the owner chose, and replaces nothing on Windows", () => {
    expect(replaced({ execArgv: ["--max_semi_space_size=8"] })).toBeNull();
    expect(replaced({ env: { NODE_OPTIONS: "--no-warnings --max-semi-space-size=8" } })).toBeNull();
    expect(replaced({ platform: "win32" })).toBeNull();
    expect(replaced({ execve: undefined })).toBeNull();
  });
});

describe.skipIf(process.platform !== "linux")("the memory of the read-only daemon", () => {
  it(`stays under ${PRIVATE_BUDGET_MB} MB of private memory after its start`, async () => {
    const home = folder();
    const settings = join(home, "settings");
    mkdirSync(settings);
    const env = { ...process.env, NODE_V8_COVERAGE: undefined, HEADROOM_HOME: home, HEADROOM_SETTINGS: settings };
    const start = (): Promise<TestDaemon> => startTestDaemon({ cli, home, env, args: ["--read-only"] });
    // The first start fills the cache, if no start before it did.
    daemon = await start();
    await daemon.stop();
    daemon = await start();
    const status = readFileSync(`/proc/${daemon.child.pid}/status`, "utf8");
    const privateMb = Number(/^RssAnon:\s+(\d+) kB$/m.exec(status)?.[1]) / 1024;
    expect(privateMb).toBeGreaterThan(20);
    expect(privateMb).toBeLessThan(PRIVATE_BUDGET_MB);
  }, 60_000);
});
