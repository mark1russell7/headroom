import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { nodeRunner, type Lease, type WorktreeRunner } from "@headroom/core";
import { type Connection } from "./client.ts";
import { WALK_LEASE_MB, WALK_SLOT } from "./walk-guard.ts";
import { WALK_NOT_STARTED, worktreeCommand, type WorktreeDeps } from "./worktree-cli.ts";

/** The subcommands that walk the trees (h245). Each one must take the guard itself. */
const WALKS: readonly (readonly string[])[] = [["list"], ["clean", "--dry-run"], ["clean"], ["clean", "--orphans", "--dry-run"], ["clean", "--orphans"]];

const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-walk-guard-")));
// The cleanup writes its record, its plan and its log in the folder of headroom. The tests give it a temp folder.
const savedHome = process.env["HEADROOM_HOME"];
process.env["HEADROOM_HOME"] = join(base, "home");
afterAll(() => {
  if (savedHome === undefined) delete process.env["HEADROOM_HOME"];
  else process.env["HEADROOM_HOME"] = savedHome;
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

/** A root with a main checkout `app` and an orphan `app-old` with no change in 10 days. */
function makeRoot(name: string): { root: string; orphan: string } {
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
}

/** A runner that counts each read and each git command of the walk. */
function countingRunner(): WorktreeRunner & { calls: number } {
  const inner = nodeRunner();
  const counted = { ...inner, calls: 0 };
  counted.git = (args) => ((counted.calls += 1), inner.git(args));
  counted.entries = (path) => ((counted.calls += 1), inner.entries(path));
  counted.stat = (path) => ((counted.calls += 1), inner.stat(path));
  return counted;
}

/** A fake daemon: it grants each lease at once and records each call. */
function fakeDaemon(leases: readonly Lease[] = []): Connection & { calls: { path: string; input: Record<string, unknown> }[] } {
  const calls: { path: string; input: Record<string, unknown> }[] = [];
  return {
    endpoint: "fake",
    calls,
    async call<T>(path: readonly string[], input: unknown): Promise<T> {
      const record = input as Record<string, unknown>;
      calls.push({ path: path.join(" "), input: record });
      if (path[1] === "status") return { leases } as T;
      if (path[1] === "lease") return { id: "L1", holder: record["holder"], job: record["job"], amounts: record["amounts"], state: "granted", reason: null } as T;
      return {} as T;
    },
  };
}

interface Harness {
  readonly deps: Partial<WorktreeDeps>;
  readonly lines: string[];
  readonly errors: string[];
}

function harness(overrides: Partial<WorktreeDeps>): Harness {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    deps: {
      output: { out: (line) => void lines.push(line), err: (line) => void errors.push(line) },
      cwd: base,
      commandLines: async () => [],
      holder: async () => "tester",
      outerLease: undefined,
      ...overrides,
    },
  };
}

describe("the walk guard of headroom worktree (h245)", () => {
  for (const walk of WALKS) {
    const name = walk.join(" ");

    it(`${name}: waits while a memory hold is on, before it reads a folder or asks for a lease`, async () => {
      const { root } = makeRoot(`hold-${name.replace(/[^a-z]+/g, "-")}`);
      const runner = countingRunner();
      const daemon = fakeDaemon();
      let available = 900;
      const atSleep: { reads: number; daemonCalls: number }[] = [];
      const { deps, errors } = harness({
        runner,
        connect: () => daemon,
        memory: async () => () => available,
        sleep: async () => {
          atSleep.push({ reads: runner.calls, daemonCalls: daemon.calls.length });
          available = 8192;
        },
      });
      const code = await worktreeCommand([...walk, "--root", root], deps);
      expect(atSleep).toEqual([{ reads: 0, daemonCalls: 0 }]);
      expect(errors.join("\n")).toContain("a memory hold is on: 900 MB available, under the hold line of 2.0 GB. The walk waits.");
      expect(code).toBe(0);
      const lease = daemon.calls.find((call) => call.path === "resources lease");
      expect(lease?.input).toMatchObject({ holder: "tester", job: `worktree ${name}`, amounts: { memory: WALK_LEASE_MB, [WALK_SLOT]: 1 } });
      expect(daemon.calls.at(-1)).toMatchObject({ path: "resources release", input: { id: "L1", reason: "the walk ended" } });
    });

    it(`${name}: takes the slot "files" when no hold is on, and releases it after the walk`, async () => {
      const { root } = makeRoot(`free-${name.replace(/[^a-z]+/g, "-")}`);
      const daemon = fakeDaemon();
      let slept = 0;
      const { deps } = harness({ runner: nodeRunner(), connect: () => daemon, memory: async () => () => 8192, sleep: async () => void (slept += 1) });
      expect(await worktreeCommand([...walk, "--root", root], deps)).toBe(0);
      expect(slept).toBe(0);
      // A clean reads the folders of the jobs before each tree. A list removes nothing, so it does not read them.
      const reads = daemon.calls.filter((call) => call.path === "resources status").length;
      expect(reads).toBe(name.startsWith("clean --orphans") ? 1 : 0);
      expect(daemon.calls.map((call) => call.path).filter((path) => path !== "resources status")).toEqual(["resources lease", "resources release"]);
      expect(daemon.calls[0]?.input["amounts"]).toEqual({ memory: WALK_LEASE_MB, [WALK_SLOT]: 1 });
    });
  }

  it("stops with 75 and reads no folder when the hold does not end in --wait", async () => {
    const { root, orphan } = makeRoot("long-hold");
    const runner = countingRunner();
    const daemon = fakeDaemon();
    const { deps, errors } = harness({ runner, connect: () => daemon, memory: async () => () => 500 });
    expect(await worktreeCommand(["clean", "--orphans", "--wait", "30ms", "--root", root], deps)).toBe(WALK_NOT_STARTED);
    expect(runner.calls).toBe(0);
    expect(daemon.calls).toEqual([]);
    expect(errors.at(-1)).toContain("the memory hold did not end in");
    expect(existsSync(join(orphan, "node_modules"))).toBe(true);
  });

  it("stops a cleanup with 75 when a hold starts during the walk and does not end, and changes no more folders", async () => {
    const { root, orphan } = makeRoot("hold-in-walk");
    const daemon = fakeDaemon();
    let available = 8192;
    const { deps, lines } = harness({
      runner: nodeRunner(),
      connect: () => daemon,
      memory: async () => () => available,
      // The command reads the command lines after the scan and before the cleanup. The hold starts there.
      commandLines: async () => ((available = 500), []),
    });
    expect(await worktreeCommand(["clean", "--orphans", "--wait", "30ms", "--root", root], deps)).toBe(WALK_NOT_STARTED);
    expect(lines.join("\n")).toContain("The run stopped: the memory hold did not end in the wait, or the daemon did not give its jobs. 1 orphans are for the next run.");
    expect(existsSync(join(orphan, "node_modules"))).toBe(true);
    expect(daemon.calls.at(-1)?.path).toBe("resources release");
  });

  it("uses the lease of an outer headroom run when that lease holds the slot, and does not release it", async () => {
    const { root } = makeRoot("outer");
    const outer = { id: "OUT", state: "granted", amounts: { memory: 900, [WALK_SLOT]: 1 } } as unknown as Lease;
    const daemon = fakeDaemon([outer]);
    const { deps } = harness({ runner: nodeRunner(), connect: () => daemon, memory: async () => () => 8192, outerLease: "OUT" });
    expect(await worktreeCommand(["list", "--root", root], deps)).toBe(0);
    expect(daemon.calls.map((call) => call.path)).toEqual(["resources status"]);
  });

  it("asks for its own slot when the outer lease does not hold the slot", async () => {
    const { root } = makeRoot("outer-no-slot");
    const outer = { id: "OUT", state: "granted", amounts: { memory: 900 } } as unknown as Lease;
    const daemon = fakeDaemon([outer]);
    const { deps } = harness({ runner: nodeRunner(), connect: () => daemon, memory: async () => () => 8192, outerLease: "OUT" });
    expect(await worktreeCommand(["list", "--root", root, "--holder", "named"], deps)).toBe(0);
    expect(daemon.calls.map((call) => call.path)).toEqual(["resources status", "resources lease", "resources release"]);
    expect(daemon.calls[1]?.input["holder"]).toBe("named");
  });

  it("walks with no lease when no daemon runs, and says so", async () => {
    const { root } = makeRoot("no-daemon");
    const { deps, errors, lines } = harness({ runner: nodeRunner(), connect: () => null, memory: async () => () => null });
    expect(await worktreeCommand(["list", "--root", root], deps)).toBe(0);
    expect(errors).toEqual(['headroom worktree list: the daemon does not run, so the walk runs without the slot "files".']);
    expect(lines[0]).toMatch(/^Worktrees under /);
  });

  it("refuses a wrong --wait with 2", async () => {
    const { root } = makeRoot("wrong-wait");
    const { deps, errors } = harness({ runner: nodeRunner(), connect: () => null, memory: async () => () => null });
    expect(await worktreeCommand(["list", "--wait", "soon", "--root", root], deps)).toBe(2);
    expect(errors[0]).toMatch(/^headroom worktree list: /);
  });
});
